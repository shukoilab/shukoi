import type { Context, MiddlewareHandler } from 'hono';
import { env, getRuntimeKey } from 'hono/adapter';
import { z } from 'zod';
import { AppError, StartupContractError } from './errors.js';
import {
  DEFAULT_REDACT_KEYS,
  type EnvironmentMode,
  getDefaultLoggerConfig,
  type LogEntry,
  type LoggerConfig,
} from './logger.js';

export interface RateLimitEntry {
  readonly count: number;
  readonly resetAtMs: number;
}

/**
 * Pluggable distributed rate-limit store interface for single-node or multi-replica clusters.
 */
export interface RateLimitStore {
  increment(key: string, windowMs: number): Promise<RateLimitEntry> | RateLimitEntry;
  get?(key: string): Promise<RateLimitEntry | undefined> | RateLimitEntry | undefined;
  delete?(key: string): Promise<void> | void;
}

/**
 * Pluggable distributed MCP session store interface for horizontal self-hosted clusters.
 */
export interface McpSessionStore<TSession = unknown> {
  get(sessionId: string): Promise<TSession | undefined> | TSession | undefined;
  set(sessionId: string, session: TSession, ttlMs: number): Promise<void> | void;
  delete(sessionId: string): Promise<void> | void;
}

export interface ReadinessCheckResult {
  readonly ok: boolean;
  readonly detail?: string;
}

export type ReadinessCheckFn = () => Promise<ReadinessCheckResult> | ReadinessCheckResult;

const SEMVER_REGEX = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const STATELESS_EDGE_RUNTIMES = new Set(['workerd', 'fastly', 'edge-light']);
const SERVER_ENV_RUNTIMES = new Set(['node', 'bun', 'deno']);

/**
 * Returns true when the current runtime is a short-lived stateless edge isolate.
 *
 * @purpose Guards fail-closed production defaults and forbids global-scope timers on edge isolates.
 */
export function isStatelessEdgeRuntime(runtimeKey: string = getRuntimeKey()): boolean {
  return STATELESS_EDGE_RUNTIMES.has(runtimeKey);
}

/**
 * Returns true when the current runtime provides eager startup process environment variables.
 *
 * @purpose Prevents `createApp()` from crashing at boot on edge runtimes where `c.env` is request-scoped.
 */
export function shouldValidateEnvAtBoot(runtimeKey: string = getRuntimeKey()): boolean {
  return SERVER_ENV_RUNTIMES.has(runtimeKey);
}

function readGlobalEnv(key: string): string | undefined {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  if (proc?.env && typeof proc.env[key] === 'string') {
    return proc.env[key];
  }
  const deno = (globalThis as { Deno?: { env?: { get(k: string): string | undefined } } }).Deno;
  if (deno?.env) {
    try {
      return deno.env.get(key);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Resolves the active environment mode from explicit config, `NODE_ENV`, or runtime posture.
 *
 * @purpose Defaults stateless edge runtimes to fail-closed `'production'` when `NODE_ENV` is unset.
 */
export function resolveEnvironmentMode(explicit?: EnvironmentMode): EnvironmentMode {
  if (explicit !== undefined) return explicit;
  const raw = readGlobalEnv('NODE_ENV');
  if (raw === 'production' || raw === 'staging' || raw === 'test' || raw === 'development') {
    return raw;
  }
  return STATELESS_EDGE_RUNTIMES.has(getRuntimeKey()) ? 'production' : 'development';
}

const RateLimitConfigSchema = z.union([
  z.literal(false),
  z.object({
    enabled: z.boolean().default(true),
    limit: z.number().int().positive().default(100),
    windowMs: z.number().int().positive().default(60_000),
    maxEntries: z.number().int().positive().default(10_000),
    keyBy: z.union([z.enum(['ip', 'principal']), z.custom<(c: Context) => string>()]).default('ip'),
    skip: z.custom<(c: Context) => boolean>().optional(),
    store: z.custom<RateLimitStore>().optional(),
  }),
]);

const TrustProxySchema = z.union([
  z.literal(false),
  z.object({
    hops: z.number().int().positive().optional(),
    trustedProxies: z.array(z.string().min(1)).optional(),
  }),
]);

const CorsConfigSchema = z.union([
  z.literal(false),
  z.object({
    enabled: z.boolean().default(true),
    origin: z.union([z.string(), z.array(z.string())]).default([]),
    allowMethods: z
      .array(z.string())
      .default(['GET', 'HEAD', 'PUT', 'POST', 'DELETE', 'PATCH', 'OPTIONS']),
    allowHeaders: z.array(z.string()).optional(),
    exposeHeaders: z.array(z.string()).optional(),
    maxAge: z.number().int().nonnegative().optional(),
    credentials: z.boolean().default(false),
  }),
]);

const CsrfConfigSchema = z.union([
  z.literal(false),
  z.object({
    enabled: z.boolean().default(true),
    origin: z.union([z.string(), z.array(z.string())]).optional(),
    secFetchSite: z
      .union([
        z.enum(['same-origin', 'same-site', 'none', 'cross-site']),
        z.array(z.enum(['same-origin', 'same-site', 'none', 'cross-site'])),
      ])
      .default('same-origin'),
  }),
]);

const HeadersConfigSchema = z.union([
  z.literal(false),
  z.object({
    enabled: z.boolean().default(true),
    overwrite: z.boolean().default(false),
    contentSecurityPolicy: z.record(z.string(), z.array(z.string())).optional(),
  }),
]);

const IpRestrictionSchema = z.union([
  z.literal(false),
  z.object({
    enabled: z.boolean().default(true),
    allowList: z.array(z.string()).default([]),
    denyList: z.array(z.string()).default([]),
  }),
]);

const CompressionConfigSchema = z.union([
  z.literal(false),
  z.object({
    mode: z.enum(['auto', 'enabled', 'disabled']).default('auto'),
    threshold: z.number().int().nonnegative().default(1024),
    encoding: z.enum(['gzip', 'deflate']).optional(),
    contentTypeFilter: z.custom<RegExp | ((contentType: string) => boolean)>().optional(),
  }),
]);

const EtagConfigSchema = z.union([
  z.literal(false),
  z.object({
    enabled: z.boolean().default(true),
    weak: z.boolean().default(false),
    retainedHeaders: z.array(z.string()).optional(),
  }),
]);

const LoggerConfigSchema = z.union([
  z.literal(false),
  z.object({
    enabled: z.boolean().default(true),
    level: z.enum(['debug', 'info', 'warn', 'error', 'fatal', 'silent']).optional(),
    format: z.enum(['ndjson', 'pretty']).optional(),
    requestLogs: z.enum(['all', 'errors-only', 'none']).optional(),
    slowRequestMs: z.number().int().positive().optional(),
    suppressPaths: z.array(z.string()).optional(),
    sampleRate: z.number().min(0).max(1).optional(),
    redactKeys: z.array(z.string()).optional(),
    sink: z.custom<(entry: LogEntry) => void>().optional(),
  }),
]);

export const AppConfigSchema = z.object({
  meta: z.object({
    title: z.string().min(1),
    version: z.string().regex(SEMVER_REGEX, 'Version must be valid SemVer (e.g. 1.0.0)'),
    description: z.string().optional(),
  }),
  environment: z
    .object({
      mode: z.enum(['development', 'staging', 'production', 'test']).optional(),
      envSchema: z.custom<z.ZodType<Record<string, unknown>>>().optional(),
    })
    .default({}),
  http: z
    .object({
      basePath: z
        .string()
        .refine((v) => v === '' || v.startsWith('/'), 'basePath must start with "/"')
        .default(''),
      requestIdHeader: z.string().min(1).default('x-request-id'),
      responseEnvelope: z.enum(['standard', 'raw']).default('standard'),
    })
    .default({ basePath: '', requestIdHeader: 'x-request-id', responseEnvelope: 'standard' }),
  logger: LoggerConfigSchema.optional(),
  security: z
    .object({
      rateLimit: RateLimitConfigSchema.default({
        enabled: true,
        limit: 100,
        windowMs: 60_000,
        maxEntries: 10_000,
        keyBy: 'ip',
      }),
      headers: HeadersConfigSchema.default({ enabled: true, overwrite: false }),
      cors: CorsConfigSchema.default({
        enabled: true,
        origin: [],
        allowMethods: ['GET', 'HEAD', 'PUT', 'POST', 'DELETE', 'PATCH', 'OPTIONS'],
        credentials: false,
      }),
      csrf: CsrfConfigSchema.default({ enabled: true, secFetchSite: 'same-origin' }),
      bodyLimit: z.union([z.literal(false), z.number().int().positive()]).default(1_048_576),
      timeout: z.union([z.literal(false), z.number().int().positive()]).default(30_000),
      ipRestriction: IpRestrictionSchema.default({ enabled: true, allowList: [], denyList: [] }),
      trustProxy: TrustProxySchema.default(false),
      maxUrlLength: z.union([z.literal(false), z.number().int().positive()]).default(2048),
      maxQueryParams: z.union([z.literal(false), z.number().int().positive()]).default(64),
    })
    .default({
      rateLimit: { enabled: true, limit: 100, windowMs: 60_000, maxEntries: 10_000, keyBy: 'ip' },
      headers: { enabled: true, overwrite: false },
      cors: {
        enabled: true,
        origin: [],
        allowMethods: ['GET', 'HEAD', 'PUT', 'POST', 'DELETE', 'PATCH', 'OPTIONS'],
        credentials: false,
      },
      csrf: { enabled: true, secFetchSite: 'same-origin' },
      bodyLimit: 1_048_576,
      timeout: 30_000,
      ipRestriction: { enabled: true, allowList: [], denyList: [] },
      trustProxy: false,
      maxUrlLength: 2048,
      maxQueryParams: 64,
    }),
  performance: z
    .object({
      compression: CompressionConfigSchema.default({ mode: 'auto', threshold: 1024 }),
      etag: EtagConfigSchema.default({ enabled: true, weak: false }),
      defaultCacheControl: z.string().optional(),
      specMemoization: z.boolean().default(true),
    })
    .default({
      compression: { mode: 'auto', threshold: 1024 },
      etag: { enabled: true, weak: false },
      specMemoization: true,
    }),
  ops: z
    .object({
      probes: z
        .union([
          z.literal(false),
          z.object({
            enabled: z.boolean().default(true),
            livenessPath: z.string().startsWith('/').default('/healthz'),
            readinessPath: z.string().startsWith('/').default('/readyz'),
            readinessChecks: z.record(z.string(), z.custom<ReadinessCheckFn>()).default({}),
          }),
        ])
        .default({
          enabled: true,
          livenessPath: '/healthz',
          readinessPath: '/readyz',
          readinessChecks: {},
        }),
      server: z
        .object({
          host: z.string().min(1).default('0.0.0.0'),
          port: z.number().int().min(0).max(65535).default(3000),
          unixSocket: z.string().min(1).optional(),
        })
        .default({ host: '0.0.0.0', port: 3000 }),
      shutdown: z
        .object({
          signals: z.array(z.enum(['SIGINT', 'SIGTERM'])).default(['SIGINT', 'SIGTERM']),
          timeoutMs: z.number().int().positive().default(10_000),
          readinessGraceMs: z.number().int().nonnegative().default(0),
        })
        .default({ signals: ['SIGINT', 'SIGTERM'], timeoutMs: 10_000, readinessGraceMs: 0 }),
    })
    .default({
      probes: {
        enabled: true,
        livenessPath: '/healthz',
        readinessPath: '/readyz',
        readinessChecks: {},
      },
      server: { host: '0.0.0.0', port: 3000 },
      shutdown: { signals: ['SIGINT', 'SIGTERM'], timeoutMs: 10_000, readinessGraceMs: 0 },
    }),
  openapi: z
    .object({
      enabled: z.boolean().default(false),
      specPath: z.string().startsWith('/').default('/openapi.json'),
      version: z.enum(['3.1.0', '3.0.3']).default('3.1.0'),
      cacheSpec: z.boolean().default(true),
      maxOriginCacheEntries: z.number().int().positive().default(64),
      servers: z
        .array(z.object({ url: z.string(), description: z.string().optional() }))
        .optional(),
      securitySchemes: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
      middleware: z.custom<MiddlewareHandler | MiddlewareHandler[]>().optional(),
    })
    .default({
      enabled: false,
      specPath: '/openapi.json',
      version: '3.1.0',
      cacheSpec: true,
      maxOriginCacheEntries: 64,
    }),
  docs: z
    .object({
      enabled: z.boolean().default(false),
      path: z.string().startsWith('/').default('/docs'),
      ui: z.enum(['scalar', 'swagger']).default('scalar'),
      pageTitle: z.string().optional(),
      cdn: z.string().optional(),
      middleware: z.custom<MiddlewareHandler | MiddlewareHandler[]>().optional(),
      unsafeAllowPublicInProd: z.boolean().default(false),
    })
    .default({ enabled: false, path: '/docs', ui: 'scalar', unsafeAllowPublicInProd: false }),
  mcp: z
    .object({
      enabled: z.boolean().default(false),
      path: z.string().startsWith('/').default('/mcp'),
      mode: z.enum(['stateless', 'stateful']).default('stateless'),
      policy: z.enum(['read-only', 'opt-in', 'all']).default('read-only'),
      allowedOrigins: z.array(z.string()).optional(),
      allowedHosts: z.array(z.string()).optional(),
      maxSessions: z.number().int().positive().default(1_000),
      sessionTtlMs: z.number().int().positive().default(900_000),
      sweepIntervalMs: z.number().int().positive().default(60_000),
      sessionStore: z.custom<McpSessionStore>().optional(),
      middleware: z.custom<MiddlewareHandler | MiddlewareHandler[]>().optional(),
      unsafeAllowUnauthenticatedAllInProd: z.boolean().default(false),
    })
    .default({
      enabled: false,
      path: '/mcp',
      mode: 'stateless',
      policy: 'read-only',
      maxSessions: 1_000,
      sessionTtlMs: 900_000,
      sweepIntervalMs: 60_000,
      unsafeAllowUnauthenticatedAllInProd: false,
    }),
});

export type AppConfigInput<TEnv extends Record<string, unknown> = Record<string, unknown>> = Omit<
  z.input<typeof AppConfigSchema>,
  'environment'
> & {
  readonly environment?: {
    readonly mode?: EnvironmentMode;
    readonly envSchema?: z.ZodType<TEnv>;
  };
};

export interface ResolvedAppConfig<TEnv extends Record<string, unknown> = Record<string, unknown>>
  extends Omit<z.output<typeof AppConfigSchema>, 'logger' | 'environment'> {
  readonly environment: {
    readonly mode: EnvironmentMode;
    readonly envSchema?: z.ZodType<TEnv>;
  };
  readonly logger: LoggerConfig;
}

/**
 * Validates `createApp()` configuration synchronously and enforces all zero-guesswork invariants.
 */
export function parseAppConfig<TEnv extends Record<string, unknown> = Record<string, unknown>>(
  rawConfig: AppConfigInput<TEnv>,
): ResolvedAppConfig<TEnv> {
  const parsed = AppConfigSchema.safeParse(rawConfig);
  if (!parsed.success) {
    throw new StartupContractError(
      'ERR_INVALID_CONFIG',
      `Invalid application configuration: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
      'Fix the invalid fields in createApp(config) according to AppConfigSchema.',
      { issues: parsed.error.issues },
    );
  }

  const data = parsed.data;
  const mode = resolveEnvironmentMode(data.environment.mode);

  // Cross-field invariant: docs requires openapi
  if (data.docs.enabled && !data.openapi.enabled) {
    throw new StartupContractError(
      'ERR_INVALID_CONFIG',
      'docs.enabled is true while openapi.enabled is false.',
      'Enable openapi: { enabled: true } when enabling interactive docs.',
    );
  }

  // Cross-field invariant: CORS wildcard + credentials
  if (
    data.security.cors !== false &&
    data.security.cors.enabled &&
    data.security.cors.credentials &&
    (data.security.cors.origin === '*' ||
      (Array.isArray(data.security.cors.origin) && data.security.cors.origin.includes('*')))
  ) {
    throw new StartupContractError(
      'ERR_INVALID_CONFIG',
      'CORS wildcard origin "*" cannot be combined with credentials: true.',
      'Specify explicit allowed origins in security.cors.origin or set credentials: false.',
    );
  }

  // Production safety locks
  if (mode === 'production') {
    if (data.docs.enabled && !data.docs.middleware && !data.docs.unsafeAllowPublicInProd) {
      throw new StartupContractError(
        'ERR_UNSAFE_PROD_CONFIG',
        'Interactive API docs (/docs) cannot be exposed publicly in production without auth middleware.',
        'Provide docs.middleware or explicitly set docs.unsafeAllowPublicInProd: true.',
      );
    }
    if (
      data.mcp.enabled &&
      data.mcp.policy === 'all' &&
      !data.mcp.middleware &&
      !data.mcp.unsafeAllowUnauthenticatedAllInProd
    ) {
      throw new StartupContractError(
        'ERR_UNSAFE_PROD_CONFIG',
        'mcp.policy "all" cannot be exposed in production without mcp.middleware.',
        'Provide mcp.middleware, switch policy to "read-only" / "opt-in", or set mcp.unsafeAllowUnauthenticatedAllInProd: true.',
      );
    }
  }

  // Stateful MCP on stateless edge runtimes
  const runtimeKey = getRuntimeKey();
  if (data.mcp.enabled && data.mcp.mode === 'stateful' && STATELESS_EDGE_RUNTIMES.has(runtimeKey)) {
    throw new StartupContractError(
      'ERR_UNSUPPORTED_STATEFUL_MCP_RUNTIME',
      `Stateful MCP mode is unsupported on stateless edge runtime "${runtimeKey}".`,
      'Use mcp.mode: "stateless" or deploy to Node.js, Bun, or Deno.',
    );
  }

  const defaultLogger = getDefaultLoggerConfig(mode);
  const resolvedLogger: LoggerConfig =
    data.logger === false
      ? { ...defaultLogger, enabled: false, level: 'silent' }
      : {
          enabled: data.logger?.enabled ?? defaultLogger.enabled,
          level: data.logger?.level ?? defaultLogger.level,
          format: data.logger?.format ?? defaultLogger.format,
          requestLogs: data.logger?.requestLogs ?? defaultLogger.requestLogs,
          slowRequestMs: data.logger?.slowRequestMs ?? defaultLogger.slowRequestMs,
          suppressPaths: data.logger?.suppressPaths ?? defaultLogger.suppressPaths,
          sampleRate: data.logger?.sampleRate ?? defaultLogger.sampleRate,
          redactKeys: data.logger?.redactKeys ?? DEFAULT_REDACT_KEYS,
          ...(data.logger?.sink !== undefined ? { sink: data.logger.sink } : {}),
        };

  return Object.freeze({
    ...data,
    environment: {
      mode,
      ...(rawConfig.environment?.envSchema !== undefined
        ? { envSchema: rawConfig.environment.envSchema }
        : {}),
    },
    logger: Object.freeze(resolvedLogger),
  }) as ResolvedAppConfig<TEnv>;
}

function readStartupEnv(): Record<string, unknown> | undefined {
  if (getRuntimeKey() === 'deno') {
    const deno = (globalThis as { Deno?: { env?: { toObject?(): Record<string, string> } } }).Deno;
    if (deno?.env?.toObject) {
      try {
        return deno.env.toObject();
      } catch {
        return undefined;
      }
    }
  }
  return (globalThis as { process?: { env?: Record<string, unknown> } }).process?.env;
}

/**
 * Validates runtime environment variables / platform bindings against `envSchema` with WeakMap caching.
 *
 * @throws `StartupContractError` during startup (`c === undefined`), or redacted `AppError` (500) per request.
 */
export function resolveRuntimeEnv<TEnv extends Record<string, unknown>>(
  c: Context | undefined,
  envSchema: z.ZodType<TEnv> | undefined,
  cache: WeakMap<object, TEnv>,
): TEnv {
  const rawEnv =
    c !== undefined ? (env(c) as Record<string, unknown> | undefined) : readStartupEnv();
  const rawSource: Record<string, unknown> =
    typeof rawEnv === 'object' && rawEnv !== null ? rawEnv : {};

  if (!envSchema) {
    return rawSource as TEnv;
  }

  const cached = cache.get(rawSource);
  if (cached !== undefined) {
    return cached;
  }

  const parsed = envSchema.safeParse(rawSource);
  if (!parsed.success) {
    const missing = parsed.error.issues
      .map((i) => `${i.path.join('.') || 'env'}: ${i.message}`)
      .join('; ');
    if (c !== undefined) {
      throw new AppError({
        status: 500,
        code: 'ERR_INVALID_ENV',
        title: 'Internal Server Error',
        detail: `Runtime environment validation failed: ${missing}`,
        exposeDetail: false,
      });
    }
    throw new StartupContractError(
      'ERR_INVALID_ENV',
      `Runtime environment validation failed: ${missing}`,
      'Set all required environment variables / runtime bindings matching environment.envSchema.',
      { issues: parsed.error.issues },
    );
  }

  cache.set(rawSource, parsed.data);
  return parsed.data;
}
