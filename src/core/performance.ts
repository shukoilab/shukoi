import type { Hono } from 'hono';
import { getRuntimeKey } from 'hono/adapter';
import { compress } from 'hono/compress';
import { etag } from 'hono/etag';
import type { ResolvedAppConfig } from './config.js';

const CDN_COMPRESSED_RUNTIMES = new Set(['workerd', 'fastly', 'edge-light', 'netlify']);

/**
 * Returns true if the current runtime's edge CDN already compresses responses natively.
 */
export function isCdnCompressedRuntime(runtimeKey: string = getRuntimeKey()): boolean {
  return CDN_COMPRESSED_RUNTIMES.has(runtimeKey);
}

/**
 * Applies runtime-aware compression (`hono/compress`) and conditional caching (`hono/etag`).
 *
 * @purpose Eliminates double-compression on CDN edge runtimes while activating Web Standard compression on self-hosted/Node/Bun/Deno/Lambda.
 */
export function applyPerformanceMiddleware(
  app: Hono,
  config: ResolvedAppConfig,
  isStreamingRequest: (path: string, method: string) => boolean,
): void {
  const { compression, etag: etagConfig } = config.performance;

  if (compression !== false && compression.mode !== 'disabled') {
    const shouldCompressRuntime = compression.mode === 'enabled' || !isCdnCompressedRuntime();

    if (shouldCompressRuntime) {
      const compressMiddleware = compress({
        threshold: compression.threshold,
        ...(compression.encoding !== undefined ? { encoding: compression.encoding } : {}),
        ...(compression.contentTypeFilter !== undefined
          ? { contentTypeFilter: compression.contentTypeFilter }
          : {}),
      });

      app.use('*', async (c, next) => {
        if (isStreamingRequest(c.req.path, c.req.method)) {
          await next();
          return;
        }
        await compressMiddleware(c, next);
      });
    }
  }

  if (etagConfig !== false && etagConfig.enabled) {
    const etagMiddleware = etag({
      weak: etagConfig.weak,
      ...(etagConfig.retainedHeaders !== undefined
        ? { retainedHeaders: etagConfig.retainedHeaders }
        : {}),
    });

    app.use('*', async (c, next) => {
      if (isStreamingRequest(c.req.path, c.req.method)) {
        await next();
        return;
      }
      await etagMiddleware(c, next);
    });
  }
}
