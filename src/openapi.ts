import type { Context, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { toOpenApiPath } from './core/contract.js';
import { StartupContractError } from './core/errors.js';
import type { AnyEndpointDefinition, ShukoiPlugin, ShukoiPluginContext } from './core/lifecycle.js';

interface CachedSpecEntry {
  readonly json: string;
  readonly etag: string;
}

function computeWeakEtag(payload: string): string {
  // Fast deterministic 64-bit FNV-1a hex digest for zero-latency ETag generation across all runtimes
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < payload.length; i += 1) {
    const c = payload.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x01000193);
  }
  return `"${(h1 >>> 0).toString(16)}-${(h2 >>> 0).toString(16)}"`;
}

function normalizeMiddlewareList(
  mw: MiddlewareHandler | MiddlewareHandler[] | undefined,
): MiddlewareHandler[] {
  if (!mw) return [];
  return Array.isArray(mw) ? mw : [mw];
}

function buildErrorResponses(): Record<number, { description: string }> {
  return {
    400: { description: 'Bad Request (RFC 9457 Problem Details)' },
    401: { description: 'Unauthorized (RFC 9457 Problem Details)' },
    403: { description: 'Forbidden (RFC 9457 Problem Details)' },
    413: { description: 'Payload Too Large (RFC 9457 Problem Details)' },
    415: { description: 'Unsupported Media Type (RFC 9457 Problem Details)' },
    422: { description: 'Unprocessable Entity — Validation Failed (RFC 9457 Problem Details)' },
    429: { description: 'Too Many Requests — Rate Limit Exceeded (RFC 9457 Problem Details)' },
    500: { description: 'Internal Server Error (RFC 9457 Problem Details)' },
  };
}

/**
 * Optional OpenAPI 3.1 / 3.0 specification and Scalar / Swagger UI documentation plugin.
 *
 * @purpose Compiles endpoint contracts once, caches serialized JSON + ETag in a bounded LRU, and serves interactive docs.
 */
export function openApiPlugin<
  TEnv extends Record<string, unknown> = Record<string, unknown>,
>(): ShukoiPlugin<TEnv> {
  return {
    name: 'shukoi-openapi',
    async setup(context: ShukoiPluginContext<TEnv>) {
      const { config, hono, endpoints } = context;
      if (!config.openapi.enabled) return;

      let zodOpenApiMod: typeof import('@hono/zod-openapi');
      try {
        zodOpenApiMod = await import('@hono/zod-openapi');
      } catch {
        throw new StartupContractError(
          'ERR_MISSING_PEER_DEPENDENCY',
          'Missing optional peer dependency "@hono/zod-openapi" required by shukoi/openapi.',
          'Install it with: npm install @hono/zod-openapi',
        );
      }

      const { OpenAPIHono, createRoute } = zodOpenApiMod;
      const openApiApp = new OpenAPIHono();

      // Register canonical RFC 9457 ProblemDetails & SuccessEnvelope schemas
      const problemSchema = z.object({
        ok: z.literal(false),
        type: z.string(),
        title: z.string(),
        status: z.number().int(),
        code: z.string(),
        detail: z.string(),
        instance: z.string(),
        requestId: z.string(),
        timestamp: z.string(),
        issues: z
          .array(
            z.object({
              location: z.string(),
              path: z.string(),
              code: z.string(),
              message: z.string(),
            }),
          )
          .optional(),
      });
      openApiApp.openAPIRegistry.register('ProblemDetails', problemSchema);

      if (config.openapi.securitySchemes) {
        for (const [name, scheme] of Object.entries(config.openapi.securitySchemes)) {
          openApiApp.openAPIRegistry.registerComponent('securitySchemes', name, scheme as never);
        }
      }

      // Pre-compile all OpenAPI-exposed endpoints once at build()
      const registerEndpoint = (ep: AnyEndpointDefinition): void => {
        const exposeOpenApi =
          ep.expose?.openapi !== undefined ? ep.expose.openapi : (ep.expose?.http ?? true);
        if (!exposeOpenApi) return;

        const status = ep.status ?? 200;
        const responses: Record<
          number,
          { description: string; content?: Record<string, { schema: z.ZodType }> }
        > = {
          ...buildErrorResponses(),
        };

        if (status === 204) {
          responses[204] = { description: ep.summary || 'No Content' };
        } else {
          const dataSchema = ep.output ?? z.unknown();
          const wrappedSchema =
            config.http.responseEnvelope === 'standard'
              ? z.object({
                  ok: z.literal(true),
                  status: z.literal(status),
                  data: dataSchema,
                  meta: z.object({
                    requestId: z.string(),
                    timestamp: z.string(),
                  }),
                })
              : dataSchema;
          responses[status] = {
            description: ep.summary,
            content: {
              'application/json': { schema: wrappedSchema },
            },
          };
        }

        if (ep.responses) {
          for (const [codeStr, spec] of Object.entries(ep.responses)) {
            const code = Number(codeStr);
            responses[code] = spec.schema
              ? {
                  description: spec.description,
                  content: { 'application/json': { schema: spec.schema } },
                }
              : { description: spec.description };
          }
        }

        const request: Record<string, unknown> = {};
        if (ep.input?.params) request.params = ep.input.params;
        if (ep.input?.query) request.query = ep.input.query;
        if (ep.input?.headers) request.headers = ep.input.headers;
        if (ep.input?.body) {
          const contentType = ep.input.contentType ?? 'application/json';
          request.body = {
            required: !ep.input.body.isOptional(),
            content: {
              [contentType]: {
                schema: ep.input.body,
              },
            },
          };
        }

        const route = createRoute({
          operationId: ep.id,
          method: ep.method,
          path: toOpenApiPath(ep.path),
          summary: ep.summary,
          ...(ep.description !== undefined ? { description: ep.description } : {}),
          ...(ep.tags !== undefined ? { tags: [...ep.tags] } : {}),
          ...(ep.deprecated !== undefined ? { deprecated: ep.deprecated } : {}),
          ...(Object.keys(request).length > 0 ? { request: request as never } : {}),
          responses: responses as never,
        });

        openApiApp.openapi(route, (() => new Response()) as never);
      };

      for (const ep of endpoints.values()) {
        registerEndpoint(ep);
      }

      // Bounded LRU cache keyed by request origin
      const originSpecCache = new Map<string, CachedSpecEntry>();
      const maxOriginEntries = config.openapi.maxOriginCacheEntries;

      const getSpecEntry = (origin: string): CachedSpecEntry => {
        if (config.openapi.cacheSpec && config.performance.specMemoization) {
          const cached = originSpecCache.get(origin);
          if (cached !== undefined) {
            originSpecCache.delete(origin);
            originSpecCache.set(origin, cached);
            return cached;
          }
        }

        const servers =
          config.openapi.servers && config.openapi.servers.length > 0
            ? config.openapi.servers.map((s) =>
                s.description !== undefined
                  ? { url: s.url, description: s.description }
                  : { url: s.url },
              )
            : [{ url: origin }];

        const doc =
          config.openapi.version === '3.1.0'
            ? openApiApp.getOpenAPI31Document({
                openapi: '3.1.0',
                info: {
                  title: config.meta.title,
                  version: config.meta.version,
                  ...(config.meta.description !== undefined
                    ? { description: config.meta.description }
                    : {}),
                },
                servers,
              })
            : openApiApp.getOpenAPIDocument({
                openapi: '3.0.3',
                info: {
                  title: config.meta.title,
                  version: config.meta.version,
                  ...(config.meta.description !== undefined
                    ? { description: config.meta.description }
                    : {}),
                },
                servers,
              });

        const json = JSON.stringify(doc);
        const entry: CachedSpecEntry = {
          json,
          etag: computeWeakEtag(json),
        };

        if (config.openapi.cacheSpec && config.performance.specMemoization) {
          if (originSpecCache.size >= maxOriginEntries) {
            const oldest = originSpecCache.keys().next().value;
            if (oldest !== undefined) originSpecCache.delete(oldest);
          }
          originSpecCache.set(origin, entry);
        }

        return entry;
      };

      const specMiddleware = normalizeMiddlewareList(config.openapi.middleware);
      if (specMiddleware.length > 0) {
        hono.use(config.openapi.specPath, ...specMiddleware);
      }
      hono.get(config.openapi.specPath, (c: Context) => {
        const reqOrigin = new URL(c.req.url).origin;
        const entry = getSpecEntry(reqOrigin);
        const ifNoneMatch = c.req.header('if-none-match');
        if (ifNoneMatch === entry.etag) {
          c.header('etag', entry.etag);
          c.header('cache-control', 'public, max-age=60');
          return c.body(null, 304);
        }
        c.header('etag', entry.etag);
        c.header('cache-control', 'public, max-age=60');
        c.header('content-type', 'application/json; charset=utf-8');
        return c.body(entry.json, 200);
      });

      if (config.docs.enabled) {
        const docsMiddleware = normalizeMiddlewareList(config.docs.middleware);
        if (docsMiddleware.length > 0) {
          hono.use(config.docs.path, ...docsMiddleware);
        }
        const specUrl =
          config.http.basePath.length > 0
            ? `${config.http.basePath}${config.openapi.specPath}`
            : config.openapi.specPath;

        if (config.docs.ui === 'scalar') {
          let scalarMod: typeof import('@scalar/hono-api-reference');
          try {
            scalarMod = await import('@scalar/hono-api-reference');
          } catch {
            throw new StartupContractError(
              'ERR_MISSING_PEER_DEPENDENCY',
              'Missing optional peer dependency "@scalar/hono-api-reference" required for Scalar docs.',
              'Install it with: npm install @scalar/hono-api-reference',
            );
          }
          const { Scalar } = scalarMod;
          hono.get(
            config.docs.path,
            Scalar({
              url: specUrl,
              pageTitle: config.docs.pageTitle ?? config.meta.title,
              ...(config.docs.cdn !== undefined ? { cdn: config.docs.cdn } : {}),
            }) as MiddlewareHandler,
          );
        } else {
          let swaggerMod: typeof import('@hono/swagger-ui');
          try {
            swaggerMod = await import('@hono/swagger-ui');
          } catch {
            throw new StartupContractError(
              'ERR_MISSING_PEER_DEPENDENCY',
              'Missing optional peer dependency "@hono/swagger-ui" required for Swagger UI docs.',
              'Install it with: npm install @hono/swagger-ui',
            );
          }
          const { swaggerUI } = swaggerMod;
          hono.get(config.docs.path, swaggerUI({ url: specUrl }) as MiddlewareHandler);
        }
      }
    },
  };
}
