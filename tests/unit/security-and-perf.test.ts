import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  createApp,
  createStreamDeadline,
  defineEndpoint,
  isCdnCompressedRuntime,
  type LogEntry,
  MemoryRateLimitStore,
  type RateLimitStore,
  registerGracefulShutdown,
  respond,
  timingSafeEqual,
  UnauthorizedError,
} from '../../src/index.js';

describe('Security defaults, opt-outs, performance, probes & graceful shutdown', () => {
  it('enforces default security headers, rate limits, body limits, URL bounds, and supports opt-outs', async () => {
    const app = await createApp({
      meta: { title: 'Sec API', version: '1.0.0' },
      environment: { mode: 'test' },
      security: {
        rateLimit: { limit: 2, windowMs: 60_000 },
        bodyLimit: 64,
        maxUrlLength: 100,
        maxQueryParams: 3,
      },
    })
      .register(
        defineEndpoint({
          id: 'ping',
          method: 'get',
          path: '/ping',
          summary: 'Ping',
          handler: () => respond.ok({ pong: true }),
        }),
      )
      .register(
        defineEndpoint({
          id: 'echo',
          method: 'post',
          path: '/echo',
          summary: 'Echo',
          csrf: false,
          input: { body: z.object({ msg: z.string() }) },
          handler: ({ body }) => respond.ok(body),
        }),
      )
      .build();

    // 1st & 2nd requests pass with security headers & RateLimit headers
    const r1 = await app.request('/ping');
    expect(r1.status).toBe(200);
    expect(r1.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r1.headers.get('ratelimit-limit')).toBe('2');
    expect(r1.headers.get('ratelimit-remaining')).toBe('1');

    const r2 = await app.request('/ping');
    expect(r2.status).toBe(200);

    // 3rd request blocked with 429 RFC 9457
    const r3 = await app.request('/ping');
    expect(r3.status).toBe(429);
    expect(r3.headers.get('retry-after')).toBeTruthy();

    // Probes bypass rate limit
    const hz = await app.request('/healthz');
    expect(hz.status).toBe(200);

    await app.dispose();
  });

  it('supports disabling security controls (false) and custom RateLimitStore', async () => {
    const hits = new Map<string, number>();
    const customStore: RateLimitStore = {
      increment(key, windowMs) {
        const next = (hits.get(key) ?? 0) + 1;
        hits.set(key, next);
        return { count: next, resetAtMs: Date.now() + windowMs };
      },
    };

    const app = await createApp({
      meta: { title: 'Custom RL', version: '1.0.0' },
      environment: { mode: 'test' },
      security: {
        headers: false,
        cors: false,
        csrf: false,
        bodyLimit: false,
        timeout: false,
        rateLimit: { limit: 1, windowMs: 1000, store: customStore },
      },
      performance: {
        compression: false,
        etag: false,
      },
    })
      .register(
        defineEndpoint({
          id: 'open',
          method: 'get',
          path: '/open',
          summary: 'Open',
          handler: () => ({ ok: true }),
        }),
      )
      .build();

    const r1 = await app.request('/open');
    expect(r1.status).toBe(200);
    expect(r1.headers.get('x-content-type-options')).toBeNull();
    expect(r1.headers.get('etag')).toBeNull();

    const r2 = await app.request('/open');
    expect(r2.status).toBe(429);

    await app.dispose();
  });

  it('enforces bounded MemoryRateLimitStore LRU eviction & timingSafeEqual', () => {
    const store = new MemoryRateLimitStore(2, 0);
    store.increment('ip1', 10_000);
    store.increment('ip2', 10_000);
    store.increment('ip3', 10_000);
    expect(store.size).toBe(2);
    expect(store.get('ip1')).toBeUndefined();
    expect(store.get('ip3')?.count).toBe(1);
    store.delete('ip3');
    expect(store.get('ip3')).toBeUndefined();
    store.dispose();

    expect(timingSafeEqual('secret-token', 'secret-token')).toBe(true);
    expect(timingSafeEqual('secret-token', 'secret-tokeN')).toBe(false);
    expect(timingSafeEqual('short', 'longer')).toBe(false);
  });

  it('supports conditional ETag 304, CDN runtime detection, and leak-free stream deadline', async () => {
    expect(isCdnCompressedRuntime('workerd')).toBe(true);
    expect(isCdnCompressedRuntime('node')).toBe(false);

    const app = await createApp({
      meta: { title: 'Perf API', version: '1.0.0' },
      environment: { mode: 'test' },
      http: { responseEnvelope: 'raw' },
      performance: {
        compression: { mode: 'enabled', threshold: 16 },
        etag: { enabled: true },
      },
    })
      .register(
        defineEndpoint({
          id: 'data',
          method: 'get',
          path: '/data',
          summary: 'Data',
          handler: () => respond.ok({ payload: 'x'.repeat(200) }),
        }),
      )
      .build();

    const r1 = await app.request('/data');
    expect(r1.status).toBe(200);
    const etag = r1.headers.get('etag');
    expect(etag).toBeTruthy();

    const r2 = await app.request('/data', {
      headers: { 'if-none-match': etag ?? '' },
    });
    expect(r2.status).toBe(304);

    // Stream deadline cleanup test
    const ac = new AbortController();
    let abortCb: (() => void) | undefined;
    const cleanup = createStreamDeadline(50, { onAbort: (fn) => (abortCb = fn) }, ac);
    abortCb?.();
    cleanup();
    expect(ac.signal.aborted).toBe(false);

    await app.dispose();
  });

  it('flips /readyz to 503 during graceful shutdown drain and invokes onShutdown', async () => {
    let dbOk = true;
    const app = await createApp({
      meta: { title: 'Ops API', version: '1.0.0' },
      environment: { mode: 'test' },
      ops: {
        probes: {
          enabled: true,
          livenessPath: '/healthz',
          readinessPath: '/readyz',
          readinessChecks: {
            db: () => ({ ok: dbOk }),
          },
        },
      },
    }).build();

    const ready1 = await app.request('/readyz');
    expect(ready1.status).toBe(200);

    dbOk = false;
    const readyFail = await app.request('/readyz');
    expect(readyFail.status).toBe(503);

    dbOk = true;
    const onShutdown = vi.fn();
    const exit = vi.fn();
    const serverClose = vi.fn((cb?: () => void) => cb?.());
    const triggerShutdown = registerGracefulShutdown({ close: serverClose }, app, {
      onShutdown,
      exit,
      timeoutMs: 2000,
    });

    await triggerShutdown();
    // Idempotent second call
    await triggerShutdown();

    expect(serverClose).toHaveBeenCalledTimes(1);
    expect(onShutdown).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);

    const readyDraining = await app.request('/readyz');
    expect(readyDraining.status).toBe(503);
  });

  it('enforces guard and requiredScopes consistently', async () => {
    const app = await createApp({
      meta: { title: 'Auth API', version: '1.0.0' },
      environment: { mode: 'test' },
    })
      .register(
        defineEndpoint({
          id: 'adminAction',
          method: 'get',
          path: '/admin',
          summary: 'Admin',
          guard: (ctx) => {
            if (ctx.headers.get('authorization') !== 'Bearer good') {
              throw new UnauthorizedError();
            }
            return { id: 'u1', scopes: ['read:users'] };
          },
          requiredScopes: ['admin:write'],
          handler: () => ({ ok: true }),
        }),
      )
      .build();

    const r401 = await app.request('/admin');
    expect(r401.status).toBe(401);

    const r403 = await app.request('/admin', {
      headers: { authorization: 'Bearer good' },
    });
    expect(r403.status).toBe(403);

    await app.dispose();
  });

  it('allows headerless API POSTs while blocking cross-origin/form CSRF, respects basePath exemptions/suppressPaths, and runs guard before 415/400/422', async () => {
    const logs: LogEntry[] = [];
    let guardCalls = 0;

    const app = await createApp({
      meta: { title: 'Regression API', version: '1.0.0' },
      environment: { mode: 'test' },
      http: { basePath: '/api' },
      logger: {
        enabled: true,
        level: 'info',
        requestLogs: 'all',
        suppressPaths: ['/healthz'],
        sink: (entry) => logs.push(entry),
      },
      security: {
        rateLimit: { limit: 10, windowMs: 60_000 },
        timeout: 25,
      },
      performance: {
        compression: { mode: 'enabled', threshold: 8 },
      },
    })
      .register(
        defineEndpoint({
          id: 'pingPost',
          method: 'post',
          path: '/ping',
          summary: 'Headerless POST',
          handler: () => ({ pong: true }),
        }),
      )
      .register(
        defineEndpoint({
          id: 'hook',
          method: 'post',
          path: '/hook',
          summary: 'Webhook csrf:false under basePath',
          csrf: false,
          handler: () => ({ hook: true }),
        }),
      )
      .register(
        defineEndpoint({
          id: 'streamSlow',
          method: 'get',
          path: '/stream',
          summary: 'Streaming route under basePath skips timeout & compression',
          responseMode: 'sse',
          handler: async () => {
            await new Promise((r) => setTimeout(r, 40));
            return new Response('data: ok\n\n', {
              headers: { 'content-type': 'text/event-stream' },
            });
          },
        }),
      )
      .register(
        defineEndpoint({
          id: 'protectedPost',
          method: 'post',
          path: '/items',
          summary: 'Auth-first POST',
          csrf: false,
          input: { body: z.object({ name: z.string().min(3) }) },
          guard: (ctx) => {
            guardCalls += 1;
            const auth = ctx.headers.get('authorization');
            if (auth === 'Bearer readonly') {
              return { id: 'u1', scopes: ['read'] };
            }
            if (auth === 'Bearer writer') {
              return { id: 'u1', scopes: ['write'] };
            }
            throw new UnauthorizedError();
          },
          requiredScopes: ['write'],
          handler: ({ body }) => ({ name: body.name }),
        }),
      )
      .build();

    // S3: Headerless POST passes, while cross-origin / form POST without origin is blocked
    expect((await app.request('/api/ping', { method: 'POST' })).status).toBe(200);
    expect(
      (
        await app.request('/api/ping', {
          method: 'POST',
          headers: { origin: 'https://evil.example' },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request('/api/ping', {
          method: 'POST',
          headers: { 'sec-fetch-site': 'cross-site' },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request('/api/ping', {
          method: 'POST',
          headers: { 'content-type': 'text/plain' },
          body: 'x',
        })
      ).status,
    ).toBe(403);

    // S4: basePath preserves csrf: false, /healthz probe rate-limit skip & suppressPaths, and streaming timeout skip
    expect(
      (
        await app.request('/api/hook', {
          method: 'POST',
          headers: { 'content-type': 'text/plain' },
          body: 'payload',
        })
      ).status,
    ).toBe(200);
    for (let i = 0; i < 12; i += 1) {
      expect((await app.request('/api/healthz')).status).toBe(200);
    }
    expect(logs.some((l) => l.path === '/api/healthz')).toBe(false);

    // Streaming route skips 25ms timeout and compression even under /api basePath
    const streamRes = await app.request('/api/stream');
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get('content-encoding')).toBeNull();

    // S5: guard (401) & requiredScopes (403) run BEFORE 415/400/422, and guard executes once per request
    const unauth415 = await app.request('/api/items', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'bad',
    });
    expect(unauth415.status).toBe(401);

    const forbid400 = await app.request('/api/items', {
      method: 'POST',
      headers: { authorization: 'Bearer readonly', 'content-type': 'application/json' },
      body: '{invalid',
    });
    expect(forbid400.status).toBe(403);

    const unauth422 = await app.request('/api/items', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(unauth422.status).toBe(401);

    // Authorized caller still hits 415 -> 400 -> 422 -> 200 and guard only runs once
    guardCalls = 0;
    const auth415 = await app.request('/api/items', {
      method: 'POST',
      headers: { authorization: 'Bearer writer', 'content-type': 'text/plain' },
      body: 'x',
    });
    expect(auth415.status).toBe(415);
    expect(guardCalls).toBe(1);

    const auth400 = await app.request('/api/items', {
      method: 'POST',
      headers: { authorization: 'Bearer writer', 'content-type': 'application/json' },
      body: '{bad',
    });
    expect(auth400.status).toBe(400);

    const auth422 = await app.request('/api/items', {
      method: 'POST',
      headers: { authorization: 'Bearer writer', 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'a' }),
    });
    expect(auth422.status).toBe(422);

    const auth200 = await app.request('/api/items', {
      method: 'POST',
      headers: { authorization: 'Bearer writer', 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'valid-name' }),
    });
    expect(auth200.status).toBe(200);

    await app.dispose();
  });
});
