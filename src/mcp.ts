import type { Context, MiddlewareHandler } from 'hono';
import { type ZodObject, type ZodRawShape, z } from 'zod';
import { resolveEndpointExposure } from './core/contract.js';
import { ForbiddenError, StartupContractError, toMcpErrorResult } from './core/errors.js';
import type { AnyEndpointDefinition, ShukoiPlugin, ShukoiPluginContext } from './core/lifecycle.js';
import { isShukoiResponse } from './core/response.js';
import { resolveClientIp } from './core/security.js';

interface CompiledMcpTool {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly endpoint: AnyEndpointDefinition;
  readonly paramKeys: ReadonlySet<string>;
  readonly queryKeys: ReadonlySet<string>;
  readonly bodyKeys: ReadonlySet<string>;
  readonly inputSchema: ZodObject<ZodRawShape> | undefined;
  readonly readOnlyHint: boolean;
  readonly idempotentHint: boolean;
}

interface StatefulSessionEntry {
  readonly server: { close(): Promise<void> };
  readonly transport: {
    handleRequest(c: Context): Promise<Response | undefined>;
    close(): Promise<void>;
  };
  expiresAtMs: number;
  lock: Promise<void>;
}

function buildCompiledMcpTool(ep: AnyEndpointDefinition): CompiledMcpTool {
  const shape: Record<string, z.ZodType> = {};
  const paramKeys = new Set<string>();
  const queryKeys = new Set<string>();
  const bodyKeys = new Set<string>();

  if (ep.input?.params) {
    for (const [k, v] of Object.entries(ep.input.params.shape)) {
      paramKeys.add(k);
      shape[k] = v as z.ZodType;
    }
  }
  if (ep.input?.query) {
    for (const [k, v] of Object.entries(ep.input.query.shape)) {
      queryKeys.add(k);
      shape[k] = v as z.ZodType;
    }
  }
  if (ep.input?.body && 'shape' in ep.input.body) {
    const bodyObj = ep.input.body as ZodObject<ZodRawShape>;
    for (const [k, v] of Object.entries(bodyObj.shape)) {
      bodyKeys.add(k);
      shape[k] = v as z.ZodType;
    }
  }

  return {
    name: ep.id,
    title: ep.summary,
    description: ep.description ?? ep.summary,
    endpoint: ep,
    paramKeys,
    queryKeys,
    bodyKeys,
    inputSchema: Object.keys(shape).length > 0 ? z.object(shape) : undefined,
    readOnlyHint: ep.method === 'get' || ep.method === 'head',
    idempotentHint: ep.method === 'get' || ep.method === 'put' || ep.method === 'delete',
  };
}

function validateOriginAndHost(
  c: Context,
  allowedOrigins: readonly string[] | undefined,
  allowedHosts: readonly string[] | undefined,
): void {
  if (allowedOrigins && allowedOrigins.length > 0) {
    const origin = c.req.header('origin');
    if (origin !== undefined && !allowedOrigins.includes(origin)) {
      throw new ForbiddenError(`Origin "${origin}" is not allowed for MCP access.`);
    }
  }
  if (allowedHosts && allowedHosts.length > 0) {
    const host = c.req.header('host');
    if (host !== undefined && !allowedHosts.includes(host)) {
      throw new ForbiddenError(`Host "${host}" is not allowed for MCP access.`);
    }
  }
}

const NOOP_STREAM_DEADLINE = (): (() => void) => () => {};

function normalizeMiddlewareList(
  mw: MiddlewareHandler | MiddlewareHandler[] | undefined,
): MiddlewareHandler[] {
  if (!mw) return [];
  return Array.isArray(mw) ? mw : [mw];
}

/**
 * Optional hardened Model Context Protocol (MCP) Streamable HTTP plugin (`shukoi/mcp`).
 *
 * @purpose Exposes eligible endpoints as MCP tools with HTTP guard/RBAC/rate-limit parity and deterministic transport cleanup.
 */
export function mcpPlugin<
  TEnv extends Record<string, unknown> = Record<string, unknown>,
>(): ShukoiPlugin<TEnv> {
  let sweeperTimer: ReturnType<typeof setInterval> | undefined;
  const statefulSessions = new Map<string, StatefulSessionEntry>();

  return {
    name: 'shukoi-mcp',
    async setup(context: ShukoiPluginContext<TEnv>) {
      const { config, hono, endpoints, hooks, resolveEnv, executeEndpoint } = context;
      if (!config.mcp.enabled) return;

      let honoMcpMod: typeof import('@hono/mcp');
      try {
        honoMcpMod = await import('@hono/mcp');
      } catch {
        throw new StartupContractError(
          'ERR_MISSING_PEER_DEPENDENCY',
          'Missing optional peer dependency "@hono/mcp" required by shukoi/mcp.',
          'Install it with: npm install @hono/mcp',
        );
      }

      let mcpServerMod: typeof import('@modelcontextprotocol/server');
      try {
        mcpServerMod = await import('@modelcontextprotocol/server');
      } catch {
        throw new StartupContractError(
          'ERR_MISSING_PEER_DEPENDENCY',
          'Missing optional peer dependency "@modelcontextprotocol/server" required by shukoi/mcp.',
          'Install it with: npm install @modelcontextprotocol/server',
        );
      }

      const { StreamableHTTPTransport } = honoMcpMod;
      const { McpServer } = mcpServerMod;

      // Pre-compile eligible endpoints once at build()
      const compiledTools: CompiledMcpTool[] = [];
      for (const ep of endpoints.values()) {
        const exposure = resolveEndpointExposure(ep, {
          openapiEnabled: config.openapi.enabled,
          mcpEnabled: config.mcp.enabled,
          mcpPolicy: config.mcp.policy,
        });
        if (exposure.mcp) {
          compiledTools.push(buildCompiledMcpTool(ep));
        }
      }

      const createConfiguredMcpServer = (getRequestContext: () => Context) => {
        const server = new McpServer({
          name: config.meta.title,
          version: config.meta.version,
        });

        for (const tool of compiledTools) {
          const toolCallback = async (args: Record<string, unknown> = {}) => {
            const c = getRequestContext();
            const reqId = (c.get('requestId') as string | undefined) ?? 'mcp-req';
            const clientIp = resolveClientIp(c, config.security.trustProxy);
            const env = resolveEnv(c);
            const start = performance.now();

            const params: Record<string, unknown> = {};
            const query: Record<string, unknown> = {};
            const body: Record<string, unknown> = {};
            const headersObj: Record<string, string> = {};

            c.req.raw.headers.forEach((v, k) => {
              headersObj[k.toLowerCase()] = v;
            });

            for (const [k, v] of Object.entries(args)) {
              if (tool.paramKeys.has(k)) params[k] = v;
              else if (tool.queryKeys.has(k)) query[k] = v;
              else if (tool.bodyKeys.has(k)) body[k] = v;
            }

            try {
              const rawResult = await executeEndpoint(
                tool.endpoint,
                {
                  params,
                  query,
                  headers: headersObj,
                  body: tool.bodyKeys.size > 0 ? body : undefined,
                },
                {
                  requestId: reqId,
                  caller: 'mcp',
                  clientIp,
                  signal: c.req.raw.signal,
                  headers: c.req.raw.headers,
                  env,
                  raw: c,
                },
              );

              const payload = isShukoiResponse(rawResult) ? rawResult.data : rawResult;
              if (hooks.onMcpToolCall) {
                const durationMs = performance.now() - start;
                await hooks.onMcpToolCall(
                  {
                    requestId: reqId,
                    caller: 'mcp',
                    clientIp,
                    signal: c.req.raw.signal,
                    headers: c.req.raw.headers,
                    env,
                    logger: context.logger,
                    principal: undefined,
                    createStreamDeadline: NOOP_STREAM_DEADLINE,
                  },
                  tool.name,
                  durationMs,
                  false,
                );
              }

              return {
                content: [
                  {
                    type: 'text' as const,
                    text: JSON.stringify(payload ?? { ok: true }),
                  },
                ],
              };
            } catch (err) {
              if (hooks.onMcpToolCall) {
                const durationMs = performance.now() - start;
                await hooks.onMcpToolCall(
                  {
                    requestId: reqId,
                    caller: 'mcp',
                    clientIp,
                    signal: c.req.raw.signal,
                    headers: c.req.raw.headers,
                    env,
                    logger: context.logger,
                    principal: undefined,
                    createStreamDeadline: NOOP_STREAM_DEADLINE,
                  },
                  tool.name,
                  durationMs,
                  true,
                );
              }
              return toMcpErrorResult(err, {
                requestId: reqId,
                isProduction: config.environment.mode === 'production',
              });
            }
          };

          server.registerTool(
            tool.name,
            {
              title: tool.title,
              description: tool.description,
              ...(tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema as never } : {}),
              annotations: {
                readOnlyHint: tool.readOnlyHint,
                idempotentHint: tool.idempotentHint,
              },
            },
            toolCallback as never,
          );
        }

        return server;
      };

      if (config.mcp.mode === 'stateful' && config.mcp.sweepIntervalMs > 0) {
        const timer = setInterval(() => {
          const now = Date.now();
          for (const [sid, entry] of statefulSessions) {
            if (entry.expiresAtMs <= now) {
              statefulSessions.delete(sid);
              void entry.transport.close().catch(() => undefined);
              void entry.server.close().catch(() => undefined);
            }
          }
        }, config.mcp.sweepIntervalMs);
        (timer as { unref?: () => void }).unref?.();
        sweeperTimer = timer;
      }

      const mcpMiddleware = normalizeMiddlewareList(config.mcp.middleware);
      if (mcpMiddleware.length > 0) {
        hono.use(config.mcp.path, ...mcpMiddleware);
      }

      hono.all(config.mcp.path, async (c: Context) => {
        validateOriginAndHost(c, config.mcp.allowedOrigins, config.mcp.allowedHosts);

        if (config.mcp.mode === 'stateless') {
          let activeContext = c;
          const server = createConfiguredMcpServer(() => activeContext);
          const transport = new StreamableHTTPTransport({ enableJsonResponse: true });
          try {
            await server.connect(transport as never);
            activeContext = c;
            const res = await transport.handleRequest(c);
            return res ?? c.body(null, 202);
          } finally {
            await Promise.allSettled([transport.close(), server.close()]);
          }
        }

        // Stateful mode with bounded LRU + TTL + per-session async lock
        const sessionId = c.req.header('mcp-session-id');
        if (c.req.method === 'DELETE' && sessionId) {
          const existing = statefulSessions.get(sessionId);
          if (existing) {
            statefulSessions.delete(sessionId);
            await existing.lock;
            await Promise.allSettled([existing.transport.close(), existing.server.close()]);
          }
          return c.body(null, 204);
        }

        if (sessionId && statefulSessions.has(sessionId)) {
          const entry = statefulSessions.get(sessionId);
          if (entry) {
            // Refresh LRU order & TTL
            statefulSessions.delete(sessionId);
            entry.expiresAtMs = Date.now() + config.mcp.sessionTtlMs;
            statefulSessions.set(sessionId, entry);

            let response: Response | undefined;
            entry.lock = entry.lock.then(async () => {
              response = await entry.transport.handleRequest(c);
            });
            await entry.lock;
            return response ?? c.body(null, 202);
          }
        }

        // New stateful session
        if (statefulSessions.size >= config.mcp.maxSessions) {
          const oldestKey = statefulSessions.keys().next().value;
          if (oldestKey !== undefined) {
            const oldest = statefulSessions.get(oldestKey);
            statefulSessions.delete(oldestKey);
            if (oldest) {
              await Promise.allSettled([oldest.transport.close(), oldest.server.close()]);
            }
          }
        }

        const newSessionId = crypto.randomUUID();
        let activeContext = c;
        const server = createConfiguredMcpServer(() => activeContext);
        const transport = new StreamableHTTPTransport({
          sessionIdGenerator: () => newSessionId,
        });

        await server.connect(transport as never);
        const entry: StatefulSessionEntry = {
          server: server as unknown as { close(): Promise<void> },
          transport: transport as unknown as {
            handleRequest(c: Context): Promise<Response | undefined>;
            close(): Promise<void>;
          },
          expiresAtMs: Date.now() + config.mcp.sessionTtlMs,
          lock: Promise.resolve(),
        };
        statefulSessions.set(newSessionId, entry);

        let response: Response | undefined;
        entry.lock = entry.lock.then(async () => {
          activeContext = c;
          response = await transport.handleRequest(c);
        });
        await entry.lock;
        return response ?? c.body(null, 202);
      });
    },

    async dispose() {
      if (sweeperTimer !== undefined) {
        clearInterval(sweeperTimer);
        sweeperTimer = undefined;
      }
      const entries = Array.from(statefulSessions.values());
      statefulSessions.clear();
      await Promise.allSettled(
        entries.flatMap((entry) => [entry.transport.close(), entry.server.close()]),
      );
    },
  };
}
