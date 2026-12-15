import type { Context, Hono } from 'hono';
import { getRuntimeKey } from 'hono/adapter';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { csrf } from 'hono/csrf';
import { HTTPException } from 'hono/http-exception';
import { ipRestriction } from 'hono/ip-restriction';
import { requestId } from 'hono/request-id';
import { secureHeaders } from 'hono/secure-headers';
import { timeout } from 'hono/timeout';
import {
  isStatelessEdgeRuntime,
  type RateLimitEntry,
  type RateLimitStore,
  type ResolvedAppConfig,
} from './config.js';
import { BadRequestError, ForbiddenError, PayloadTooLargeError, RateLimitError } from './errors.js';

/**
 * Bounded LRU + TTL in-memory rate-limit store with lazy `.unref()` background sweeper.
 *
 * @purpose Prevents OOM attacks via unbounded IP maps, avoids global-scope timers on edge isolates, and prevents zombie timers in Node/Bun/Deno.
 */
export class MemoryRateLimitStore implements RateLimitStore {
  private readonly buckets = new Map<string, RateLimitEntry>();
  private readonly maxEntries: number;
  private readonly sweepIntervalMs: number;
  private sweepTimer: ReturnType<typeof setInterval> | undefined;
  private disposed = false;

  constructor(maxEntries = 10_000, sweepIntervalMs = 60_000) {
    this.maxEntries = Math.max(1, maxEntries);
    this.sweepIntervalMs = sweepIntervalMs;
  }

  private ensureSweeperStarted(): void {
    if (
      this.sweepTimer === undefined &&
      !this.disposed &&
      this.sweepIntervalMs > 0 &&
      !isStatelessEdgeRuntime()
    ) {
      const timer = setInterval(() => this.sweepExpired(), this.sweepIntervalMs);
      (timer as { unref?: () => void }).unref?.();
      this.sweepTimer = timer;
    }
  }

  get size(): number {
    return this.buckets.size;
  }

  increment(key: string, windowMs: number): RateLimitEntry {
    this.ensureSweeperStarted();
    const now = Date.now();
    const existing = this.buckets.get(key);

    if (existing !== undefined && existing.resetAtMs > now) {
      const updated: RateLimitEntry = {
        count: existing.count + 1,
        resetAtMs: existing.resetAtMs,
      };
      // Refresh LRU insertion order
      this.buckets.delete(key);
      this.buckets.set(key, updated);
      return updated;
    }

    if (existing !== undefined) {
      this.buckets.delete(key);
    } else if (this.buckets.size >= this.maxEntries) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey !== undefined) {
        this.buckets.delete(oldestKey);
      }
    }

    const fresh: RateLimitEntry = {
      count: 1,
      resetAtMs: now + windowMs,
    };
    this.buckets.set(key, fresh);
    return fresh;
  }

  get(key: string): RateLimitEntry | undefined {
    const entry = this.buckets.get(key);
    if (entry === undefined) return undefined;
    if (entry.resetAtMs <= Date.now()) {
      this.buckets.delete(key);
      return undefined;
    }
    return entry;
  }

  delete(key: string): void {
    this.buckets.delete(key);
  }

  sweepExpired(): void {
    const now = Date.now();
    for (const [k, v] of this.buckets) {
      if (v.resetAtMs <= now) {
        this.buckets.delete(k);
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.sweepTimer !== undefined) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    this.buckets.clear();
  }
}

const textEncoder = new TextEncoder();

/**
 * Constant-time string comparison safe against timing side-channel attacks across all Web runtimes.
 */
export function timingSafeEqual(a: string, b: string): boolean {
  const bytesA = textEncoder.encode(a);
  const bytesB = textEncoder.encode(b);
  const maxLen = Math.max(bytesA.length, bytesB.length);
  let diff = bytesA.length ^ bytesB.length;
  for (let i = 0; i < maxLen; i += 1) {
    const byteA = bytesA[i] ?? 0;
    const byteB = bytesB[i] ?? 0;
    diff |= byteA ^ byteB;
  }
  return diff === 0;
}

function ipv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    num = (num << 8) | octet;
  }
  return num >>> 0;
}

function ipMatchesRule(ip: string, rule: string): boolean {
  if (ip === rule) return true;
  const slashIdx = rule.indexOf('/');
  if (slashIdx === -1) return false;
  const network = rule.slice(0, slashIdx);
  const prefix = Number(rule.slice(slashIdx + 1));
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  const ipNum = ipv4ToUint32(ip);
  const netNum = ipv4ToUint32(network);
  if (ipNum === null || netNum === null) return false;
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return (ipNum & mask) === (netNum & mask);
}

function normalizeIp(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('::ffff:')) {
    return trimmed.slice(7);
  }
  return trimmed;
}

function getSocketRemoteIp(c: Context): string | undefined {
  const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)
    ?.incoming;
  if (incoming?.socket?.remoteAddress) {
    return normalizeIp(incoming.socket.remoteAddress);
  }
  return undefined;
}

/**
 * Spoof-proof client IP resolver respecting `security.trustProxy` and runtime connection metadata.
 *
 * @purpose Prevents `X-Forwarded-For` header spoofing from bypassing rate limits or IP restrictions.
 */
export function resolveClientIp(
  c: Context,
  trustProxy: ResolvedAppConfig['security']['trustProxy'],
): string {
  const runtime = getRuntimeKey();
  if (runtime === 'workerd') {
    const cfIp = c.req.header('cf-connecting-ip');
    if (cfIp) return normalizeIp(cfIp);
  }

  const socketIp = getSocketRemoteIp(c);

  if (trustProxy === false) {
    return socketIp ?? '127.0.0.1';
  }

  const xff = c.req.header('x-forwarded-for');
  if (!xff) {
    return socketIp ?? '127.0.0.1';
  }

  const chain = xff
    .split(',')
    .map(normalizeIp)
    .filter((item) => item.length > 0);
  if (chain.length === 0) {
    return socketIp ?? '127.0.0.1';
  }

  if (trustProxy.trustedProxies && trustProxy.trustedProxies.length > 0) {
    if (socketIp && !trustProxy.trustedProxies.some((rule) => ipMatchesRule(socketIp, rule))) {
      return socketIp;
    }
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const candidate = chain[i];
      if (
        candidate !== undefined &&
        !trustProxy.trustedProxies.some((rule) => ipMatchesRule(candidate, rule))
      ) {
        return candidate;
      }
    }
    return chain[0] ?? socketIp ?? '127.0.0.1';
  }

  const hops = trustProxy.hops ?? 1;
  const idx = Math.max(0, chain.length - hops);
  return chain[idx] ?? socketIp ?? '127.0.0.1';
}

/**
 * Enforces URL length and query parameter count bounds prior to routing.
 */
export function enforceUrlAndQueryBounds(
  urlStr: string,
  maxUrlLength: number | false,
  maxQueryParams: number | false,
): void {
  if (maxUrlLength !== false && urlStr.length > maxUrlLength) {
    throw new BadRequestError(`Request URL exceeds maximum length of ${maxUrlLength} characters.`);
  }
  if (maxQueryParams !== false) {
    const qIdx = urlStr.indexOf('?');
    if (qIdx !== -1) {
      const queryPart = urlStr.slice(qIdx + 1);
      if (queryPart.length > 0) {
        let count = 1;
        for (let i = 0; i < queryPart.length; i += 1) {
          if (queryPart.charCodeAt(i) === 38 /* '&' */) {
            count += 1;
            if (count > maxQueryParams) {
              throw new BadRequestError(
                `Query string exceeds maximum of ${maxQueryParams} parameters.`,
              );
            }
          }
        }
      }
    }
  }
}

/**
 * Evaluates a rate-limit rule against a `RateLimitStore` and sets standard `RateLimit-*` headers.
 */
export async function checkRateLimit(options: {
  readonly store: RateLimitStore;
  readonly key: string;
  readonly limit: number;
  readonly windowMs: number;
  readonly setHeader?: (name: string, value: string) => void;
}): Promise<void> {
  const entry = await options.store.increment(options.key, options.windowMs);
  const remaining = Math.max(0, options.limit - entry.count);
  const resetEpochSec = Math.ceil(entry.resetAtMs / 1000);
  const retryAfterSec = Math.max(1, Math.ceil((entry.resetAtMs - Date.now()) / 1000));

  if (options.setHeader) {
    options.setHeader('ratelimit-limit', String(options.limit));
    options.setHeader('ratelimit-remaining', String(remaining));
    options.setHeader('ratelimit-reset', String(resetEpochSec));
  }

  if (entry.count > options.limit) {
    throw new RateLimitError({
      limit: options.limit,
      remaining: 0,
      resetEpochSec,
      retryAfterSec,
    });
  }
}

/**
 * Installs all default-on, configurable security middleware layers onto the Hono app.
 */
export function applySecurityMiddleware(
  app: Hono,
  config: ResolvedAppConfig,
  rateLimitStore: RateLimitStore,
  options: {
    readonly isStreamingRequest: (path: string, method: string) => boolean;
    readonly isCsrfExempt: (path: string, method: string) => boolean;
    readonly isProbePath: (path: string) => boolean;
  },
): void {
  const { security, http } = config;

  // 1. Request ID correlation
  app.use(
    '*',
    requestId({
      headerName: http.requestIdHeader,
    }),
  );

  // 2. URL & query parameter bounds
  if (security.maxUrlLength !== false || security.maxQueryParams !== false) {
    app.use('*', async (c, next) => {
      enforceUrlAndQueryBounds(c.req.url, security.maxUrlLength, security.maxQueryParams);
      await next();
    });
  }

  // 3. HTTP Security Headers
  if (security.headers !== false && security.headers.enabled) {
    app.use(
      '*',
      secureHeaders({
        overwrite: security.headers.overwrite,
        ...(security.headers.contentSecurityPolicy !== undefined
          ? { contentSecurityPolicy: security.headers.contentSecurityPolicy }
          : {}),
      }),
    );
  }

  // 4. Strict CORS policy
  if (security.cors !== false && security.cors.enabled) {
    app.use(
      '*',
      cors({
        origin: security.cors.origin,
        allowMethods: security.cors.allowMethods,
        credentials: security.cors.credentials,
        ...(security.cors.allowHeaders !== undefined
          ? { allowHeaders: security.cors.allowHeaders }
          : {}),
        ...(security.cors.exposeHeaders !== undefined
          ? { exposeHeaders: security.cors.exposeHeaders }
          : {}),
        ...(security.cors.maxAge !== undefined ? { maxAge: security.cors.maxAge } : {}),
      }),
    );
  }

  // 5. CSRF / Fetch-Metadata protection (with per-endpoint csrf: false exemption)
  if (security.csrf !== false && security.csrf.enabled) {
    const csrfMiddleware = csrf({
      ...(security.csrf.origin !== undefined ? { origin: security.csrf.origin } : {}),
      secFetchSite: security.csrf.secFetchSite,
    });
    app.use('*', async (c, next) => {
      if (options.isCsrfExempt(c.req.path, c.req.method)) {
        await next();
        return;
      }
      // Non-browser API requests lacking Content-Type, Origin, and Sec-Fetch-Site are not CSRF
      // vectors; skip so Hono's `|| 'text/plain'` fallback does not block headerless POSTs.
      if (
        !c.req.header('content-type') &&
        !c.req.header('origin') &&
        !c.req.header('sec-fetch-site')
      ) {
        await next();
        return;
      }
      await csrfMiddleware(c, next);
    });
  }

  // 6. IP Allowlist / Denylist
  if (
    security.ipRestriction !== false &&
    security.ipRestriction.enabled &&
    (security.ipRestriction.allowList.length > 0 || security.ipRestriction.denyList.length > 0)
  ) {
    app.use(
      '*',
      ipRestriction(
        (c) => resolveClientIp(c, security.trustProxy),
        {
          allowList: security.ipRestriction.allowList,
          denyList: security.ipRestriction.denyList,
        },
        () => {
          throw new ForbiddenError('IP address is not permitted.');
        },
      ),
    );
  }

  // 7. Request Body Size Cap
  if (security.bodyLimit !== false) {
    const maxBytes = security.bodyLimit;
    app.use(
      '*',
      bodyLimit({
        maxSize: maxBytes,
        onError: () => {
          throw new PayloadTooLargeError(maxBytes);
        },
      }),
    );
  }

  // 8. Request Execution Timeout (skipped on streaming/SSE routes)
  if (security.timeout !== false) {
    const durationMs = security.timeout;
    const timeoutMiddleware = timeout(
      durationMs,
      () =>
        new HTTPException(408, { message: `Request execution exceeded ${durationMs}ms timeout.` }),
    );
    app.use('*', async (c, next) => {
      if (options.isStreamingRequest(c.req.path, c.req.method)) {
        await next();
        return;
      }
      await timeoutMiddleware(c, next);
    });
  }

  // 9. Multi-runtime Global Rate Limiter (skips /healthz & /readyz)
  if (security.rateLimit !== false && security.rateLimit.enabled) {
    const rlConfig = security.rateLimit;
    app.use('*', async (c, next) => {
      if (options.isProbePath(c.req.path)) {
        await next();
        return;
      }
      if (rlConfig.skip?.(c)) {
        await next();
        return;
      }
      const key =
        typeof rlConfig.keyBy === 'function'
          ? rlConfig.keyBy(c)
          : `global:${resolveClientIp(c, security.trustProxy)}`;

      await checkRateLimit({
        store: rateLimitStore,
        key,
        limit: rlConfig.limit,
        windowMs: rlConfig.windowMs,
        setHeader: (name, value) => c.header(name, value),
      });
      await next();
    });
  }
}
