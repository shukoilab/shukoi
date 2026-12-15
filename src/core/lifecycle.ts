import { type Context, Hono } from 'hono';
import type { ZodType } from 'zod';
import {
  type AppConfigInput,
  parseAppConfig,
  type RateLimitStore,
  type ResolvedAppConfig,
  resolveRuntimeEnv,
  shouldValidateEnvAtBoot,
} from './config.js';
import { createUnifiedContext, type UnifiedContext } from './context.js';
import {
  type EndpointDefinition,
  type EndpointInputContract,
  resolveEndpointExposure,
  validateEndpointContract,
} from './contract.js';
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
  StartupContractError,
  toProblemDetails,
  UnsupportedMediaTypeError,
  zodErrorToValidationError,
} from './errors.js';
import { createLogger, type StructuredLogger, stripBasePath } from './logger.js';
import { applyPerformanceMiddleware } from './performance.js';
import { sendEnvelopeResponse } from './response.js';
import {
  applySecurityMiddleware,
  checkRateLimit,
  MemoryRateLimitStore,
  resolveClientIp,
} from './security.js';
import { registerOperationalProbes, type ShutdownControllerTarget } from './shutdown.js';

export type AnyEndpointDefinition = EndpointDefinition<
  EndpointInputContract | undefined,
  ZodType | undefined,
  Record<string, unknown>,
  unknown
>;

export interface ShukoiHooks<TEnv extends Record<string, unknown> = Record<string, unknown>> {
  readonly onBeforeHandler?: (
    ctx: UnifiedContext<TEnv, unknown>,
    endpoint: AnyEndpointDefinition,
  ) => Promise<void> | void;
  readonly onAfterHandler?: (
    ctx: UnifiedContext<TEnv, unknown>,
    endpoint: AnyEndpointDefinition,
    durationMs: number,
    status: number,
  ) => Promise<void> | void;
  readonly onError?: (
    error: unknown,
    ctx: UnifiedContext<TEnv, unknown> | undefined,
    endpoint?: AnyEndpointDefinition,
  ) => Promise<void> | void;
  readonly onMcpToolCall?: (
    ctx: UnifiedContext<TEnv, unknown>,
    toolName: string,
    durationMs: number,
    isError: boolean,
  ) => Promise<void> | void;
}

export interface ShukoiPluginContext<
  TEnv extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly hono: Hono;
  readonly config: ResolvedAppConfig<TEnv>;
  readonly logger: StructuredLogger;
  readonly endpoints: ReadonlyMap<string, AnyEndpointDefinition>;
  readonly rateLimitStore: RateLimitStore;
  readonly hooks: ShukoiHooks<TEnv>;
  resolveEnv(c?: Context): TEnv;
  executeEndpoint(
    endpoint: AnyEndpointDefinition,
    rawInput: {
      readonly params?: Record<string, unknown>;
      readonly query?: Record<string, unknown>;
      readonly headers?: Record<string, unknown>;
      readonly body?: unknown;
    },
    baseCtx: {
      readonly requestId: string;
      readonly caller: 'http' | 'mcp';
      readonly clientIp: string;
      readonly signal: AbortSignal;
      readonly headers: Headers;
      readonly env: TEnv;
      readonly raw?: Context;
    },
  ): Promise<unknown>;
}

export interface ShukoiPlugin<TEnv extends Record<string, unknown> = Record<string, unknown>> {
  readonly name: string;
  setup(context: ShukoiPluginContext<TEnv>): Promise<void> | void;
  dispose?(): Promise<void> | void;
}

export interface ShukoiApp<TEnv extends Record<string, unknown> = Record<string, unknown>>
  extends ShutdownControllerTarget {
  readonly config: ResolvedAppConfig<TEnv>;
  readonly logger: StructuredLogger;
  readonly hono: Hono;
  readonly endpoints: ReadonlyMap<string, AnyEndpointDefinition>;
  readonly fetch: (
    request: Request,
    env?: unknown,
    executionCtx?: unknown,
  ) => Response | Promise<Response>;
  readonly request: (
    input: string | Request | URL,
    requestInit?: RequestInit,
    Env?: unknown,
    executionCtx?: unknown,
  ) => Response | Promise<Response>;
  register<
    TEndpoint extends EndpointDefinition<
      EndpointInputContract | undefined,
      ZodType | undefined,
      TEnv,
      unknown
    >,
  >(endpoint: TEndpoint): ShukoiAppBuilder<TEnv>;
  dispose(): Promise<void>;
}

export interface ShukoiAppBuilder<TEnv extends Record<string, unknown> = Record<string, unknown>> {
  readonly config: ResolvedAppConfig<TEnv>;
  readonly logger: StructuredLogger;
  register<
    TInput extends EndpointInputContract | undefined = undefined,
    TOutput extends ZodType | undefined = undefined,
    TPrincipal = unknown,
  >(endpoint: EndpointDefinition<TInput, TOutput, TEnv, TPrincipal>): ShukoiAppBuilder<TEnv>;
  usePlugin(plugin: ShukoiPlugin<TEnv>): ShukoiAppBuilder<TEnv>;
  build(): Promise<ShukoiApp<TEnv>> | ShukoiApp<TEnv>;
}

function extractPrincipalScopes(principal: unknown): ReadonlySet<string> {
  if (typeof principal !== 'object' || principal === null) {
    return new Set();
  }
  const scopes = (principal as { scopes?: unknown }).scopes;
  if (scopes instanceof Set) {
    return new Set(Array.from(scopes).map(String));
  }
  if (Array.isArray(scopes)) {
    return new Set(scopes.map(String));
  }
  return new Set();
}

function getQueryObject(c: Context): Record<string, unknown> {
  const url = new URL(c.req.url);
  const out: Record<string, unknown> = {};
  for (const key of url.searchParams.keys()) {
    const all = url.searchParams.getAll(key);
    out[key] = all.length > 1 ? all : all[0];
  }
  return out;
}

function getLowercaseHeadersObject(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

async function parseHttpBody(
  c: Context,
  inputContract: EndpointInputContract | undefined,
): Promise<unknown> {
  if (!inputContract?.body) return undefined;
  const expectedContentType = inputContract.contentType ?? 'application/json';
  const actualContentType = c.req.header('content-type') ?? '';
  if (expectedContentType === 'application/json') {
    if (!actualContentType.toLowerCase().includes('application/json')) {
      if (actualContentType.length > 0 || !inputContract.body.isOptional()) {
        throw new UnsupportedMediaTypeError('application/json');
      }
      return undefined;
    }
    try {
      return await c.req.json();
    } catch {
      throw new BadRequestError('Malformed JSON request body.');
    }
  }
  if (
    expectedContentType === 'application/x-www-form-urlencoded' ||
    expectedContentType === 'multipart/form-data'
  ) {
    if (!actualContentType.toLowerCase().includes(expectedContentType)) {
      throw new UnsupportedMediaTypeError(expectedContentType);
    }
    return await c.req.parseBody();
  }
  return undefined;
}

interface RawEndpointInput {
  readonly params?: Record<string, unknown>;
  readonly query?: Record<string, unknown>;
  readonly headers?: Record<string, unknown>;
  readonly body?: unknown;
}

/**
 * Creates a new `shukoi` application builder with validated configuration, security defaults, and lifecycle hooks.
 *
 * @purpose Single entry point for defining contracts, registering plugins, and sealing an immutable runtime app.
 */
export function createApp<TEnv extends Record<string, unknown> = Record<string, unknown>>(
  rawConfig: AppConfigInput<TEnv>,
  hooks: ShukoiHooks<TEnv> = {},
): ShukoiAppBuilder<TEnv> {
  const config = parseAppConfig(rawConfig);
  const logger = createLogger(config.logger, {}, config.http.basePath);
  const envCache = new WeakMap<object, TEnv>();

  // Validate Node/Bun/Deno process env eagerly when envSchema is supplied
  if (config.environment.envSchema !== undefined && shouldValidateEnvAtBoot()) {
    resolveRuntimeEnv(undefined, config.environment.envSchema, envCache);
  }

  const rootHono =
    config.http.basePath.length > 0 ? new Hono().basePath(config.http.basePath) : new Hono();

  const customStore =
    config.security.rateLimit !== false ? config.security.rateLimit.store : undefined;
  const internalMemoryStore =
    customStore === undefined && config.security.rateLimit !== false
      ? new MemoryRateLimitStore(config.security.rateLimit.maxEntries)
      : undefined;
  const rateLimitStore: RateLimitStore =
    customStore ?? internalMemoryStore ?? new MemoryRateLimitStore(1);

  const endpointMap = new Map<string, AnyEndpointDefinition>();
  const endpointIds = new Set<string>();
  const plugins: ShukoiPlugin<TEnv>[] = [];
  const streamingRoutes = new Set<string>();
  const csrfExemptRoutes = new Set<string>();
  let sealed = false;
  let draining = false;

  const isStreamingRequest = (path: string, method: string): boolean =>
    streamingRoutes.has(`${method.toUpperCase()}:${stripBasePath(path, config.http.basePath)}`);

  const isCsrfExempt = (path: string, method: string): boolean =>
    csrfExemptRoutes.has(`${method.toUpperCase()}:${stripBasePath(path, config.http.basePath)}`);

  const isProbePath = (path: string): boolean => {
    if (config.ops.probes === false || !config.ops.probes.enabled) return false;
    const routePath = stripBasePath(path, config.http.basePath);
    return (
      routePath === config.ops.probes.livenessPath || routePath === config.ops.probes.readinessPath
    );
  };

  applySecurityMiddleware(rootHono, config, rateLimitStore, {
    isStreamingRequest,
    isCsrfExempt,
    isProbePath,
  });

  applyPerformanceMiddleware(rootHono, config, isStreamingRequest);

  // Request timing & quiet-in-production structured logging middleware
  rootHono.use('*', async (c, next) => {
    const start = performance.now();
    await next();
    const durationMs = performance.now() - start;
    const reqId = (c.get('requestId') as string | undefined) ?? 'unknown';
    logger.logRequest({
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      durationMs,
      requestId: reqId,
      caller: 'http',
    });
  });

  // Operational probes (/healthz & /readyz)
  registerOperationalProbes(rootHono, config, () => draining);

  // Global RFC 9457 Not Found & Error handlers
  rootHono.notFound((c) => {
    const reqId = (c.get('requestId') as string | undefined) ?? 'unknown';
    const { problem, appError } = toProblemDetails(
      new NotFoundError(`Route ${c.req.method} ${c.req.path} not found.`),
      {
        instance: c.req.path,
        requestId: reqId,
        isProduction: config.environment.mode === 'production',
      },
    );
    for (const [k, v] of Object.entries(appError.headers)) {
      c.header(k, v);
    }
    return c.json(problem, 404, { 'content-type': 'application/problem+json; charset=utf-8' });
  });

  rootHono.onError((err, c) => {
    const reqId = (c.get('requestId') as string | undefined) ?? 'unknown';
    const { problem, appError } = toProblemDetails(err, {
      instance: c.req.path,
      requestId: reqId,
      isProduction: config.environment.mode === 'production',
    });

    if (hooks.onError) {
      void Promise.resolve(hooks.onError(err, undefined)).catch(() => undefined);
    }

    if (appError.status >= 500) {
      logger.error(`Unhandled error on ${c.req.method} ${c.req.path}`, err, { requestId: reqId });
    }

    for (const [k, v] of Object.entries(appError.headers)) {
      c.header(k, v);
    }
    return c.json(problem, appError.status as 400, {
      'content-type': 'application/problem+json; charset=utf-8',
    });
  });

  const executeEndpointCore = async (
    endpoint: AnyEndpointDefinition,
    rawInputOrLoader: RawEndpointInput | (() => Promise<RawEndpointInput>),
    baseCtx: {
      readonly requestId: string;
      readonly caller: 'http' | 'mcp';
      readonly clientIp: string;
      readonly signal: AbortSignal;
      readonly headers: Headers;
      readonly env: TEnv;
      readonly raw?: Context;
    },
  ): Promise<unknown> => {
    const reqLogger = logger.child({
      requestId: baseCtx.requestId,
      endpointId: endpoint.id,
      caller: baseCtx.caller,
    });

    // Enforce AuthN (guard) & AuthZ (requiredScopes) before body parsing or input validation
    const preGuardCtx = createUnifiedContext({
      requestId: baseCtx.requestId,
      caller: baseCtx.caller,
      clientIp: baseCtx.clientIp,
      signal: baseCtx.signal,
      headers: baseCtx.headers,
      env: baseCtx.env,
      logger: reqLogger,
      principal: undefined,
      ...(baseCtx.raw !== undefined ? { raw: baseCtx.raw } : {}),
    });

    const principal = endpoint.guard ? await endpoint.guard(preGuardCtx) : undefined;

    if (endpoint.requiredScopes && endpoint.requiredScopes.length > 0) {
      const granted = extractPrincipalScopes(principal);
      const missing = endpoint.requiredScopes.filter((s) => !granted.has(s));
      if (missing.length > 0) {
        throw new ForbiddenError(`Missing required scopes: ${missing.join(', ')}`);
      }
    }

    const ctx = createUnifiedContext({
      requestId: baseCtx.requestId,
      caller: baseCtx.caller,
      clientIp: baseCtx.clientIp,
      signal: baseCtx.signal,
      headers: baseCtx.headers,
      env: baseCtx.env,
      logger: reqLogger,
      principal,
      ...(baseCtx.raw !== undefined ? { raw: baseCtx.raw } : {}),
    });

    // Per-endpoint rate limit (enforced identically for HTTP and MCP)
    if (endpoint.rateLimit !== undefined && endpoint.rateLimit !== false) {
      const epRl = endpoint.rateLimit;
      const rlKey =
        typeof epRl.keyBy === 'function'
          ? `ep:${endpoint.id}:${epRl.keyBy(ctx)}`
          : epRl.keyBy === 'principal'
            ? `ep:${endpoint.id}:p:${String((principal as { id?: unknown } | undefined)?.id ?? baseCtx.clientIp)}`
            : `ep:${endpoint.id}:ip:${baseCtx.clientIp}`;

      await checkRateLimit({
        store: rateLimitStore,
        key: rlKey,
        limit: epRl.limit,
        windowMs: epRl.windowMs,
        ...(baseCtx.raw !== undefined
          ? { setHeader: (name: string, value: string) => baseCtx.raw?.header(name, value) }
          : {}),
      });
    }

    // Load & validate input schemas after auth and per-endpoint rate limit
    const rawInput =
      typeof rawInputOrLoader === 'function' ? await rawInputOrLoader() : rawInputOrLoader;
    let parsedParams: unknown;
    let parsedQuery: unknown;
    let parsedHeaders: unknown;
    let parsedBody: unknown;

    if (endpoint.input?.params) {
      const res = endpoint.input.params.safeParse(rawInput.params ?? {});
      if (!res.success) throw zodErrorToValidationError(res.error, 'params');
      parsedParams = res.data;
    }
    if (endpoint.input?.query) {
      const res = endpoint.input.query.safeParse(rawInput.query ?? {});
      if (!res.success) throw zodErrorToValidationError(res.error, 'query');
      parsedQuery = res.data;
    }
    if (endpoint.input?.headers) {
      const res = endpoint.input.headers.safeParse(rawInput.headers ?? {});
      if (!res.success) throw zodErrorToValidationError(res.error, 'headers');
      parsedHeaders = res.data;
    }
    if (endpoint.input?.body) {
      const res = endpoint.input.body.safeParse(rawInput.body);
      if (!res.success) throw zodErrorToValidationError(res.error, 'body');
      parsedBody = res.data;
    }

    const start = performance.now();
    try {
      if (hooks.onBeforeHandler) {
        await hooks.onBeforeHandler(ctx, endpoint);
      }
      const result = await endpoint.handler(
        {
          params: parsedParams as never,
          query: parsedQuery as never,
          headers: parsedHeaders as never,
          body: parsedBody as never,
        },
        ctx,
      );
      if (hooks.onAfterHandler) {
        const durationMs = performance.now() - start;
        await hooks.onAfterHandler(ctx, endpoint, durationMs, endpoint.status ?? 200);
      }
      return result;
    } catch (err) {
      if (hooks.onError) {
        await hooks.onError(err, ctx, endpoint);
      }
      throw err;
    }
  };

  const builder: ShukoiAppBuilder<TEnv> = {
    config,
    logger,

    register(endpoint) {
      if (sealed) {
        throw new StartupContractError(
          'ERR_APP_SEALED',
          `Cannot register endpoint "${endpoint.id}" after build() has sealed the application.`,
          'Register all endpoints before calling build().',
        );
      }

      const typedEndpoint = endpoint as unknown as AnyEndpointDefinition;
      validateEndpointContract(typedEndpoint, endpointIds, {
        openapiEnabled: config.openapi.enabled,
        mcpEnabled: config.mcp.enabled,
        mcpPolicy: config.mcp.policy,
      });

      endpointIds.add(typedEndpoint.id);
      endpointMap.set(typedEndpoint.id, typedEndpoint);

      if (typedEndpoint.responseMode === 'stream' || typedEndpoint.responseMode === 'sse') {
        streamingRoutes.add(`${typedEndpoint.method.toUpperCase()}:${typedEndpoint.path}`);
      }
      if (typedEndpoint.csrf === false) {
        csrfExemptRoutes.add(`${typedEndpoint.method.toUpperCase()}:${typedEndpoint.path}`);
      }

      const exposure = resolveEndpointExposure(typedEndpoint, {
        openapiEnabled: config.openapi.enabled,
        mcpEnabled: config.mcp.enabled,
        mcpPolicy: config.mcp.policy,
      });

      if (exposure.http) {
        const method = typedEndpoint.method;
        rootHono.on(method.toUpperCase(), typedEndpoint.path, async (c) => {
          const reqId = (c.get('requestId') as string | undefined) ?? 'unknown';
          const resolvedEnv = resolveRuntimeEnv(c, config.environment.envSchema, envCache);
          const clientIp = resolveClientIp(c, config.security.trustProxy);

          const result = await executeEndpointCore(
            typedEndpoint,
            async () => ({
              params: c.req.param() as Record<string, unknown>,
              query: getQueryObject(c),
              headers: getLowercaseHeadersObject(c.req.raw.headers),
              body: await parseHttpBody(c, typedEndpoint.input),
            }),
            {
              requestId: reqId,
              caller: 'http',
              clientIp,
              signal: c.req.raw.signal,
              headers: c.req.raw.headers,
              env: resolvedEnv,
              raw: c,
            },
          );

          return sendEnvelopeResponse(c, result, {
            requestId: reqId,
            defaultStatus: typedEndpoint.status ?? 200,
            responseEnvelope: config.http.responseEnvelope,
            ...(config.performance.defaultCacheControl !== undefined
              ? { defaultCacheControl: config.performance.defaultCacheControl }
              : {}),
          });
        });
      }

      return builder;
    },

    usePlugin(plugin) {
      if (sealed) {
        throw new StartupContractError(
          'ERR_APP_SEALED',
          `Cannot attach plugin "${plugin.name}" after build() has sealed the application.`,
          'Attach all plugins via usePlugin() before calling build().',
        );
      }
      plugins.push(plugin);
      return builder;
    },

    async build() {
      if (sealed) {
        return appInstance;
      }
      sealed = true;

      const pluginCtx: ShukoiPluginContext<TEnv> = {
        hono: rootHono,
        config,
        logger,
        endpoints: endpointMap,
        rateLimitStore,
        hooks,
        resolveEnv: (c) => resolveRuntimeEnv(c, config.environment.envSchema, envCache),
        executeEndpoint: (endpoint, rawInput, baseCtx) =>
          executeEndpointCore(endpoint, rawInput, baseCtx),
      };

      for (const plugin of plugins) {
        await plugin.setup(pluginCtx);
      }

      return appInstance;
    },
  };

  const appInstance: ShukoiApp<TEnv> = {
    config,
    logger,
    hono: rootHono,
    endpoints: endpointMap,
    fetch: (request, env, executionCtx) =>
      rootHono.fetch(request, env as never, executionCtx as never),
    request: (input, requestInit, Env, executionCtx) =>
      rootHono.request(input, requestInit, Env as never, executionCtx as never),
    register(endpoint) {
      if (sealed) {
        throw new StartupContractError(
          'ERR_APP_SEALED',
          `Cannot register endpoint "${endpoint.id}" after build() has sealed the application.`,
          'Register all endpoints before calling build().',
        );
      }
      return builder.register(endpoint as never);
    },
    isDraining: () => draining,
    markDraining: () => {
      draining = true;
    },
    async dispose() {
      draining = true;
      for (const plugin of plugins) {
        if (plugin.dispose) {
          await plugin.dispose();
        }
      }
      internalMemoryStore?.dispose();
    },
  };

  return builder;
}
