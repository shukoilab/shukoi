import type { Context } from 'hono';
import type { StructuredLogger } from './logger.js';

export interface StreamAbortable {
  onAbort(listener: () => void): void;
}

/**
 * Frozen, protocol-agnostic execution context passed to every `guard` and `handler`.
 *
 * @purpose Provides uniform access to requestId, caller, validated clientIp, env, signal, logger, and leak-free streaming deadlines.
 */
export interface UnifiedContext<
  TEnv extends Record<string, unknown> = Record<string, unknown>,
  TPrincipal = unknown,
> {
  readonly requestId: string;
  readonly caller: 'http' | 'mcp';
  readonly clientIp: string;
  readonly signal: AbortSignal;
  readonly headers: Headers;
  readonly env: TEnv;
  readonly logger: StructuredLogger;
  readonly principal: TPrincipal;
  readonly raw?: Context;
  createStreamDeadline(ms: number, stream: StreamAbortable): () => void;
}

/**
 * Creates a leak-free stream deadline timer wired to `stream.onAbort`.
 */
export function createStreamDeadline(
  ms: number,
  stream: StreamAbortable,
  controller: AbortController,
): () => void {
  const timer = setTimeout(() => {
    controller.abort(new Error(`Stream deadline of ${ms}ms exceeded`));
  }, ms);
  (timer as { unref?: () => void }).unref?.();

  const cleanup = (): void => {
    clearTimeout(timer);
  };
  stream.onAbort(cleanup);
  return cleanup;
}

/**
 * Builds a frozen `UnifiedContext` instance for an HTTP or MCP invocation.
 */
export function createUnifiedContext<
  TEnv extends Record<string, unknown> = Record<string, unknown>,
  TPrincipal = unknown,
>(params: {
  readonly requestId: string;
  readonly caller: 'http' | 'mcp';
  readonly clientIp: string;
  readonly signal: AbortSignal;
  readonly headers: Headers;
  readonly env: TEnv;
  readonly logger: StructuredLogger;
  readonly principal: TPrincipal;
  readonly raw?: Context;
}): UnifiedContext<TEnv, TPrincipal> {
  const ctx: UnifiedContext<TEnv, TPrincipal> = {
    requestId: params.requestId,
    caller: params.caller,
    clientIp: params.clientIp,
    signal: params.signal,
    headers: params.headers,
    env: params.env,
    logger: params.logger,
    principal: params.principal,
    ...(params.raw !== undefined ? { raw: params.raw } : {}),
    createStreamDeadline(ms: number, stream: StreamAbortable) {
      const ac = new AbortController();
      return createStreamDeadline(ms, stream, ac);
    },
  };
  return Object.freeze(ctx);
}
