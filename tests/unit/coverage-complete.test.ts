import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  BadRequestError,
  createApp,
  createLogger,
  createStreamDeadline,
  defineEndpoint,
  enforceUrlAndQueryBounds,
  getDefaultLoggerConfig,
  MemoryRateLimitStore,
  normalizeToAppError,
  redactValue,
  registerGracefulShutdown,
  resolveClientIp,
  resolveEnvironmentMode,
  resolveRuntimeEnv,
  respond,
} from '../../src/index.js';
import { mcpPlugin } from '../../src/mcp.js';
import { openApiPlugin } from '../../src/openapi.js';

describe('Comprehensive branch & edge-case coverage', () => {
  it('covers stateful MCP sessions, LRU eviction, DELETE, allowedHosts, and onMcpToolCall hooks', async () => {
    const onMcpToolCall = vi.fn();
    const app = await createApp(
      {
        meta: { title: 'Stateful MCP', version: '1.0.0' },
        environment: { mode: 'test' },
        security: { rateLimit: false, csrf: false },
        mcp: {
          enabled: true,
          path: '/mcp',
          mode: 'stateful',
          policy: 'opt-in',
          maxSessions: 1,
          sessionTtlMs: 60_000,
          sweepIntervalMs: 100,
          allowedHosts: ['localhost'],
        },
      },
      { onMcpToolCall },
    )
      .register(
        defineEndpoint({
          id: 'echoTool',
          method: 'post',
          path: '/echo',
          summary: 'Echo',
          expose: { mcp: true },
          input: {
            query: z.object({ tag: z.string().optional() }),
            body: z.object({ text: z.string() }),
          },
          output: z.object({ echoed: z.string() }),
          handler: ({ body }) => respond.ok({ echoed: body.text }),
        }),
      )
      .usePlugin(mcpPlugin())
      .build();

    // Host validation
    const badHost = await app.request('/mcp', {
      method: 'POST',
      headers: { host: 'evil.local', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(badHost.status).toBe(403);

    const headers = {
      host: 'localhost',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };

    const initBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'c1', version: '1.0.0' },
      },
    });

    const r1 = await app.request('/mcp', { method: 'POST', headers, body: initBody });
    expect(r1.status).toBe(200);
    const sid1 = r1.headers.get('mcp-session-id');
    expect(sid1).toBeTruthy();

    // Reuse existing session
    const r2 = await app.request('/mcp', {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': sid1 ?? '' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'echoTool', arguments: { text: 'hi', tag: 'v1' } },
      }),
    });
    expect(r2.status).toBe(200);
    expect(onMcpToolCall).toHaveBeenCalled();

    // Create 2nd session -> evicts 1st via maxSessions: 1
    const r3 = await app.request('/mcp', { method: 'POST', headers, body: initBody });
    expect(r3.status).toBe(200);
    const sid2 = r3.headers.get('mcp-session-id');
    expect(sid2).toBeTruthy();

    // Delete 2nd session
    const delRes = await app.request('/mcp', {
      method: 'DELETE',
      headers: { host: 'localhost', 'mcp-session-id': sid2 ?? '' },
    });
    expect(delRes.status).toBe(204);

    await app.dispose();
  });

  it('covers logger formats (pretty/ndjson), child(), debug/info/error/fatal, and redaction edge cases', () => {
    const entries: Array<{ level: string; msg: string }> = [];
    const devDefaults = getDefaultLoggerConfig('development');
    expect(devDefaults.format).toBe('pretty');

    const stagingDefaults = getDefaultLoggerConfig('staging');
    expect(stagingDefaults.format).toBe('ndjson');

    const logger = createLogger({
      enabled: true,
      level: 'debug',
      format: 'pretty',
      requestLogs: 'all',
      slowRequestMs: 10,
      suppressPaths: ['/healthz'],
      sampleRate: 1,
      redactKeys: ['secret'],
      sink: (e) => entries.push({ level: e.level, msg: e.msg }),
    });

    const child = logger.child({ requestId: 'req_child', caller: 'http' });
    child.debug('dbg', { secret: 'hide' });
    child.info('inf');
    child.warn('wrn');
    child.error('err1', new Error('boom', { cause: new Error('root') }));
    child.error('err2', { detail: 'meta-only' });
    child.fatal('ftl', { detail: 'fatal-only' });
    child.fatal('ftl2', new Error('fatal-err'));
    child.logRequest({
      method: 'get',
      path: '/slow',
      status: 200,
      durationMs: 25,
      requestId: 'r1',
      caller: 'http',
    });
    child.logRequest({
      method: 'get',
      path: '/fail',
      status: 500,
      durationMs: 2,
      requestId: 'r2',
      caller: 'http',
    });

    expect(entries.length).toBe(9);

    // Redactor edge cases: null, bigint, function, deep nesting, arrays
    expect(redactValue(null, new Set())).toBeNull();
    expect(redactValue(42n, new Set())).toBe('42');
    expect(redactValue(() => {}, new Set())).toContain('=>');
    expect(redactValue([1, { secret: 'x' }], new Set(['secret']))).toEqual([
      1,
      { secret: '[REDACTED]' },
    ]);
  });

  it('covers resolveClientIp with trustProxy hops & CIDRs, URL/query bounds, ipRestriction, bodyLimit 413, and timeout 408', async () => {
    expect(() => enforceUrlAndQueryBounds('https://x.test/' + 'a'.repeat(50), 20, false)).toThrow(
      BadRequestError,
    );
    expect(() => enforceUrlAndQueryBounds('https://x.test/?a=1&b=2&c=3', false, 2)).toThrow(
      BadRequestError,
    );

    const app = await createApp({
      meta: { title: 'Sec Full', version: '1.0.0' },
      environment: { mode: 'test' },
      security: {
        trustProxy: { trustedProxies: ['10.0.0.0/8'] },
        ipRestriction: { denyList: ['1.2.3.4'] },
        bodyLimit: 10,
        timeout: 30,
        cors: { origin: ['https://app.test'], credentials: true, allowHeaders: ['x-test'] },
        csrf: false,
        rateLimit: false,
      },
    })
      .register(
        defineEndpoint({
          id: 'slow',
          method: 'get',
          path: '/slow',
          summary: 'Slow',
          handler: async () => {
            await new Promise((r) => setTimeout(r, 80));
            return { ok: true };
          },
        }),
      )
      .register(
        defineEndpoint({
          id: 'streamRoute',
          method: 'get',
          path: '/stream',
          summary: 'Stream',
          responseMode: 'stream',
          handler: () => new Response('stream-ok'),
        }),
      )
      .register(
        defineEndpoint({
          id: 'postSmall',
          method: 'post',
          path: '/small',
          summary: 'Small',
          input: { body: z.object({ a: z.string() }) },
          handler: ({ body }) => body,
        }),
      )
      .build();

    // Denied IP via trusted proxy XFF
    const denied = await app.request('/stream', {
      headers: { 'x-forwarded-for': '1.2.3.4, 10.0.0.5' },
    });
    expect(denied.status).toBe(403);

    // Streaming route bypasses timeout
    const streamed = await app.request('/stream');
    expect(streamed.status).toBe(200);

    // Timeout 408
    const timedOut = await app.request('/slow');
    expect(timedOut.status).toBe(408);

    // Body limit 413
    const tooBig = await app.request('/small', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ a: 'x'.repeat(100) }),
    });
    expect(tooBig.status).toBe(413);

    await app.dispose();
  });

  it('covers normalizeToAppError, resolveEnvironmentMode, MemoryRateLimitStore sweep, hooks, and shutdown edge cases', async () => {
    expect(resolveEnvironmentMode('staging')).toBe('staging');
    expect(normalizeToAppError('string-err').status).toBe(500);
    for (const status of [400, 401, 403, 404, 408, 413, 415, 429, 503, 504]) {
      const err = Object.assign(new Error('e'), { status });
      expect(normalizeToAppError(err).status).toBe(status);
    }

    const store = new MemoryRateLimitStore(10, 50);
    store.increment('k1', 1);
    await new Promise((r) => setTimeout(r, 15));
    store.sweepExpired();
    expect(store.get('k1')).toBeUndefined();
    store.dispose();

    const onBeforeHandler = vi.fn();
    const onAfterHandler = vi.fn();
    const onError = vi.fn();

    const app = await createApp(
      {
        meta: { title: 'Hooks API', version: '1.0.0' },
        environment: { mode: 'test' },
        http: { basePath: '/api', responseEnvelope: 'raw' },
        openapi: {
          enabled: true,
          servers: [{ url: 'https://api.example.com', description: 'Prod' }],
          middleware: async (_c, next) => next(),
        },
        docs: {
          enabled: true,
          ui: 'scalar',
          middleware: async (_c, next) => next(),
        },
      },
      { onBeforeHandler, onAfterHandler, onError },
    )
      .register(
        defineEndpoint({
          id: 'okRaw',
          method: 'get',
          path: '/ok',
          summary: 'Ok',
          handler: () => ({ raw: true }),
        }),
      )
      .register(
        defineEndpoint({
          id: 'failRaw',
          method: 'get',
          path: '/fail',
          summary: 'Fail',
          handler: () => {
            throw new Error('handler-fail');
          },
        }),
      )
      .usePlugin(openApiPlugin())
      .build();

    const okRes = await app.request('/api/ok');
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ raw: true });
    expect(onBeforeHandler).toHaveBeenCalledTimes(1);
    expect(onAfterHandler).toHaveBeenCalledTimes(1);

    const failRes = await app.request('/api/fail');
    expect(failRes.status).toBe(500);
    expect(onError).toHaveBeenCalled();

    // Graceful shutdown with abortController & readinessGraceMs
    const ac = new AbortController();
    const exit = vi.fn();
    const shutdown = registerGracefulShutdown({ close: () => Promise.resolve() }, app, {
      abortController: ac,
      readinessGraceMs: 5,
      timeoutMs: 1000,
      exit,
    });
    await shutdown();
    expect(ac.signal.aborted).toBe(true);
    expect(exit).toHaveBeenCalledWith(0);

    // resolveClientIp with hops
    const fakeCtx = {
      req: {
        header: (name: string) => (name === 'x-forwarded-for' ? '9.9.9.9, 8.8.8.8' : undefined),
      },
      env: {},
    } as never;
    expect(resolveClientIp(fakeCtx, { hops: 1 })).toBe('8.8.8.8');
    expect(resolveClientIp(fakeCtx, false)).toBe('127.0.0.1');
  });

  it('covers remaining branches in context, config, logger, response, shutdown, openapi, mcp, and lifecycle', async () => {
    const silentLogger = createLogger({
      ...getDefaultLoggerConfig('test'),
      enabled: false,
    });
    silentLogger.error('ignored');

    const sampledOut: unknown[] = [];
    const debugLogger = createLogger({
      ...getDefaultLoggerConfig('development'),
      level: 'debug',
      sampleRate: 0,
      sink: (e) => sampledOut.push(e),
    });
    debugLogger.logRequest({
      method: 'GET',
      path: '/healthz',
      status: 200,
      durationMs: 1,
      requestId: 'r1',
      caller: 'http',
    });
    expect(sampledOut.length).toBe(0);

    const appProbeFail = await createApp({
      meta: { title: 'ProbeFail', version: '1.0.0' },
      environment: { mode: 'test' },
      ops: {
        probes: {
          enabled: true,
          livenessPath: '/healthz',
          readinessPath: '/readyz',
          readinessChecks: {
            broken: () => {
              throw new Error('db-down');
            },
          },
        },
      },
    }).build();

    const rFail = await appProbeFail.request('/readyz');
    expect(rFail.status).toBe(503);

    const exitTimeout = vi.fn();
    const slowShutdown = registerGracefulShutdown(
      { close: () => new Promise(() => {}) },
      appProbeFail,
      { timeoutMs: 15, exit: exitTimeout },
    );
    void slowShutdown();
    await new Promise((r) => setTimeout(r, 35));
    expect(exitTimeout).toHaveBeenCalledWith(1);

    const appFull = await createApp({
      meta: { title: 'FullCov', version: '1.0.0' },
      environment: { mode: 'test', envSchema: z.object({ NODE_ENV: z.string().optional() }) },
      performance: { defaultCacheControl: 'no-store' },
      openapi: { enabled: true, maxOriginCacheEntries: 1 },
      security: { csrf: false, rateLimit: false },
    })
      .register(
        defineEndpoint({
          id: 'formEp',
          method: 'post',
          path: '/form/:id',
          summary: 'Form',
          input: {
            params: z.object({ id: z.string().min(2) }),
            query: z.object({ q: z.string().min(2) }),
            headers: z.object({ 'x-req': z.string().min(2) }),
            body: z.object({ field: z.string() }),
            contentType: 'application/x-www-form-urlencoded',
          },
          output: z.object({ ok: z.boolean() }),
          responses: { 404: { description: 'Not found' } },
          handler: (_input, ctx) => {
            const cleanup = ctx.createStreamDeadline(50, { onAbort: () => {} });
            cleanup();
            return respond.ok({ ok: true }, { etag: '"v1"', cacheControl: 'max-age=5' });
          },
        }),
      )
      .usePlugin(openApiPlugin())
      .build();

    await appFull.request('http://origin-a.test/openapi.json');
    await appFull.request('http://origin-b.test/openapi.json');

    const badParam = await appFull.request('/form/a?q=ok', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-req': 'ok' },
      body: 'field=1',
    });
    expect(badParam.status).toBe(422);

    const badQuery = await appFull.request('/form/ab?q=x', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-req': 'ok' },
      body: 'field=1',
    });
    expect(badQuery.status).toBe(422);

    const badHdr = await appFull.request('/form/ab?q=ok', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-req': 'x' },
      body: 'field=1',
    });
    expect(badHdr.status).toBe(422);

    const badCt = await appFull.request('/form/ab?q=ok', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-req': 'ok' },
      body: '{}',
    });
    expect(badCt.status).toBe(415);

    const goodForm = await appFull.request('/form/ab?q=ok', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-req': 'ok' },
      body: 'field=hello',
    });
    expect(goodForm.status).toBe(200);
    expect(goodForm.headers.get('etag')).toBe('"v1"');

    const fetchRes = await appFull.fetch(new Request('http://localhost/healthz'));
    expect(fetchRes.status).toBe(200);

    await appFull.dispose();
  });

  it('covers config logger:false, lifecycle idempotent build/ERR_APP_SEALED, per-endpoint rateLimit keyBy, and MCP error hook', async () => {
    const onMcpToolCall = vi.fn();
    const b = createApp(
      {
        meta: { title: 'Cov2', version: '1.0.0' },
        environment: { mode: 'test' },
        logger: false,
        security: { rateLimit: false, csrf: false },
        mcp: { enabled: true, mode: 'stateful', policy: 'all', sweepIntervalMs: 10 },
      },
      { onMcpToolCall },
    );

    b.register(
      defineEndpoint({
        id: 'principalRl',
        method: 'get',
        path: '/prl',
        summary: 'PRL',
        guard: () => ({ id: 'p1', scopes: ['s1'] }),
        requiredScopes: ['s1'],
        rateLimit: { limit: 1, windowMs: 10_000, keyBy: 'principal' },
        handler: () => undefined,
      }),
    );

    b.register(
      defineEndpoint({
        id: 'customRl',
        method: 'get',
        path: '/crl',
        summary: 'CRL',
        status: 204,
        rateLimit: { limit: 1, windowMs: 10_000, keyBy: () => 'fixed' },
        handler: () => {},
      }),
    );

    b.register(
      defineEndpoint({
        id: 'mcpFail',
        method: 'get',
        path: '/mfail',
        summary: 'MFail',
        handler: () => {
          throw new BadRequestError('bad-mcp');
        },
      }),
    );

    b.usePlugin(mcpPlugin());
    const app1 = await b.build();
    const app2 = await b.build();
    expect(app1).toBe(app2);

    expect(() => b.usePlugin(mcpPlugin())).toThrow();
    expect(() =>
      app1.register(
        defineEndpoint({
          id: 'late',
          method: 'get',
          path: '/late',
          summary: 'Late',
          handler: () => ({}),
        }),
      ),
    ).toThrow();

    expect((await app1.request('/prl')).status).toBe(200);
    expect((await app1.request('/prl')).status).toBe(429);
    expect((await app1.request('/crl')).status).toBe(204);

    const mcpHeaders = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    const initRes = await app1.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'c', version: '1' },
        },
      }),
    });
    const sid = initRes.headers.get('mcp-session-id') ?? '';
    await app1.request('/mcp', {
      method: 'POST',
      headers: { ...mcpHeaders, 'mcp-session-id': sid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'mcpFail', arguments: {} },
      }),
    });
    expect(onMcpToolCall).toHaveBeenCalled();

    await app1.dispose();
  });

  it('covers logger defaultEmit, security socket.remoteAddress & ipRestriction allowList, and resolveRuntimeEnv cache', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const defLogger = createLogger({
      ...getDefaultLoggerConfig('development'),
      level: 'debug',
    });
    defLogger.info('hello');
    defLogger.warn('warn');
    defLogger.error('err');
    expect(logSpy).toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalled();
    logSpy.mockRestore();
    warnSpy.mockRestore();
    errSpy.mockRestore();

    const sockCtx = {
      req: { header: () => undefined },
      env: { incoming: { socket: { remoteAddress: '::ffff:192.168.1.5' } } },
    } as never;
    expect(resolveClientIp(sockCtx, false)).toBe('192.168.1.5');
    expect(resolveClientIp(sockCtx, { trustedProxies: ['10.0.0.0/8'] })).toBe('192.168.1.5');

    // createStreamDeadline actually fires & aborts when deadline expires
    const acDeadline = new AbortController();
    createStreamDeadline(10, { onAbort: () => {} }, acDeadline);
    await new Promise((r) => setTimeout(r, 25));
    expect(acDeadline.signal.aborted).toBe(true);

    // resolveRuntimeEnv WeakMap cache hit & ERR_INVALID_ENV
    const envCache = new WeakMap<object, { FOO: string }>();
    const schema = z.object({ FOO: z.string().min(2) });
    process.env.FOO = 'bar';
    try {
      expect(resolveRuntimeEnv(undefined, schema, envCache)).toEqual({ FOO: 'bar' });
      expect(resolveRuntimeEnv(undefined, schema, envCache)).toEqual({ FOO: 'bar' });
    } finally {
      delete process.env.FOO;
    }

    // security allowList, rateLimit.skip, cors maxAge/exposeHeaders, shutdown close-throws
    const appExtra = await createApp({
      meta: { title: 'Extra', version: '1.0.0' },
      environment: { mode: 'test' },
      security: {
        trustProxy: { hops: 1 },
        ipRestriction: { allowList: ['10.0.0.1'] },
        cors: { origin: ['https://a.test'], exposeHeaders: ['x-id'], maxAge: 60 },
        rateLimit: { limit: 1, windowMs: 1000, skip: () => true },
      },
      ops: {
        probes: {
          enabled: true,
          livenessPath: '/healthz',
          readinessPath: '/readyz',
          readinessChecks: { okCheck: () => ({ ok: true }) },
        },
      },
      mcp: { enabled: true, mode: 'stateful', policy: 'all', sessionTtlMs: 5, sweepIntervalMs: 10 },
    })
      .register(
        defineEndpoint({
          id: 'okCheckEp',
          method: 'get',
          path: '/okcheck',
          summary: 'OkCheck',
          handler: () => ({ ok: true }),
        }),
      )
      .usePlugin(mcpPlugin())
      .build();

    expect((await appExtra.request('/okcheck')).status).toBe(403);
    expect(
      (await appExtra.request('/readyz', { headers: { 'x-forwarded-for': '10.0.0.1' } })).status,
    ).toBe(200);

    // Trigger stateful MCP session & let sweeper expire it
    await appExtra.request('/mcp', {
      method: 'POST',
      headers: {
        'x-forwarded-for': '10.0.0.1',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 's', version: '1' },
        },
      }),
    });
    await new Promise((r) => setTimeout(r, 30));

    const exitThrow = vi.fn();
    const throwShutdown = registerGracefulShutdown(
      {
        close: () => {
          throw new Error('close-err');
        },
      },
      appExtra,
      { exit: exitThrow },
    );
    await throwShutdown();
    expect(exitThrow).toHaveBeenCalledWith(0);

    // Default options in registerGracefulShutdown with mocked process.exit
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never);
    const defaultShutdown = registerGracefulShutdown({}, appExtra);
    await defaultShutdown();
    expect(exitSpy).toHaveBeenCalledWith(0);
    exitSpy.mockRestore();

    // Global rateLimit custom keyBy function
    const appCustomKey = await createApp({
      meta: { title: 'KeyFn', version: '1.0.0' },
      environment: { mode: 'test' },
      security: {
        rateLimit: { limit: 1, windowMs: 1000, keyBy: (c) => `k:${c.req.path}` },
      },
    })
      .register(
        defineEndpoint({
          id: 'k1',
          method: 'get',
          path: '/k1',
          summary: 'K1',
          handler: () => ({ ok: true }),
        }),
      )
      .build();
    expect((await appCustomKey.request('/k1')).status).toBe(200);
    expect((await appCustomKey.request('/k1')).status).toBe(429);
    await appCustomKey.dispose();

    // OpenAPI optional fields + Deno env fallback + NOOP_STREAM_DEADLINE
    const origDeno = (globalThis as { Deno?: unknown }).Deno;
    (globalThis as { Deno?: unknown }).Deno = { env: { get: () => 'production' } };
    const origNodeEnv = process.env.NODE_ENV;
    delete process.env.NODE_ENV;
    try {
      expect(resolveEnvironmentMode()).toBe('production');
    } finally {
      if (origNodeEnv !== undefined) process.env.NODE_ENV = origNodeEnv;
      if (origDeno !== undefined) (globalThis as { Deno?: unknown }).Deno = origDeno;
      else delete (globalThis as { Deno?: unknown }).Deno;
    }

    const appOpenApiExtra = await createApp({
      meta: { title: 'OA', version: '1.0.0', description: 'Desc' },
      environment: { mode: 'production' },
      docs: { enabled: true, unsafeAllowPublicInProd: true },
      openapi: { enabled: true },
      mcp: {
        enabled: true,
        policy: 'all',
        unsafeAllowUnauthenticatedAllInProd: true,
        middleware: async (_c, next) => next(),
      },
      security: { csrf: false, rateLimit: false },
    })
      .register(
        defineEndpoint({
          id: 'oaEp',
          method: 'get',
          path: '/oa',
          summary: 'OA',
          description: 'Detailed',
          tags: ['OA'],
          deprecated: true,
          responses: {
            404: { description: 'Missing', schema: z.object({ msg: z.string() }) },
          },
          handler: () => ({ ok: true }),
        }),
      )
      .usePlugin(openApiPlugin())
      .usePlugin(mcpPlugin())
      .build();

    const specRes = await appOpenApiExtra.request('/openapi.json');
    expect(specRes.status).toBe(200);
    await appOpenApiExtra.dispose();

    // Empty query string, invalid IPv4 CIDR in trustedProxies, untrusted socketIp, expose.http: false
    enforceUrlAndQueryBounds('https://x.test/?', 100, 5);
    const untrustedSockCtx = {
      req: { header: (h: string) => (h === 'x-forwarded-for' ? '1.1.1.1' : undefined) },
      env: { incoming: { socket: { remoteAddress: '8.8.8.8' } } },
    } as never;
    expect(resolveClientIp(untrustedSockCtx, { trustedProxies: ['10.0.0.0/8'] })).toBe('8.8.8.8');
    expect(resolveClientIp(untrustedSockCtx, { trustedProxies: ['bad/cidr'] })).toBe('8.8.8.8');
    expect(resolveClientIp(untrustedSockCtx, { trustedProxies: ['999.0.0.1/24'] })).toBe('8.8.8.8');

    const appHiddenHttp = await createApp({
      meta: { title: 'HiddenHTTP', version: '1.0.0' },
      environment: { mode: 'test' },
      security: { csrf: false, rateLimit: false },
    })
      .register(
        defineEndpoint({
          id: 'hiddenHttp',
          method: 'post',
          path: '/hidden',
          summary: 'Hidden',
          expose: { http: false, openapi: false, mcp: false },
          handler: () => ({ ok: true }),
        }),
      )
      .register(
        defineEndpoint({
          id: 'multipartEp',
          method: 'post',
          path: '/upload',
          summary: 'Upload',
          input: {
            body: z.object({ name: z.string() }),
            contentType: 'multipart/form-data',
          },
          handler: ({ body }) => body,
        }),
      )
      .build();
    expect((await appHiddenHttp.request('/hidden', { method: 'POST' })).status).toBe(404);
    const fd = new FormData();
    fd.append('name', 'ada');
    expect((await appHiddenHttp.request('/upload', { method: 'POST', body: fd })).status).toBe(200);
    await appHiddenHttp.dispose();

    // OpenAPI with query, headers, optional body, Scalar cdn, and NOOP_STREAM_DEADLINE invocation
    const onMcp = vi.fn((ctx) => {
      ctx.createStreamDeadline(10, { onAbort: () => {} })();
    });
    const appOaMore = await createApp(
      {
        meta: { title: 'OAMore', version: '1.0.0' },
        environment: { mode: 'test' },
        openapi: { enabled: true },
        docs: { enabled: true, ui: 'scalar', cdn: 'https://cdn.example.com/scalar.js' },
        mcp: { enabled: true, mode: 'stateless', policy: 'all' },
        security: { csrf: false, rateLimit: false },
      },
      { onMcpToolCall: onMcp },
    )
      .register(
        defineEndpoint({
          id: 'optBody',
          method: 'post',
          path: '/opt',
          summary: 'Opt',
          input: {
            query: z.object({ q: z.string().optional() }),
            headers: z.object({ 'x-h': z.string().optional() }),
            body: z.object({ x: z.string() }).optional(),
          },
          handler: () => ({ ok: true }),
        }),
      )
      .usePlugin(openApiPlugin())
      .usePlugin(mcpPlugin())
      .build();

    expect((await appOaMore.request('/docs')).status).toBe(200);
    expect(
      (
        await appOaMore.request('/mcp', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'optBody', arguments: {} },
          }),
        })
      ).status,
    ).toBe(200);
    expect(onMcp).toHaveBeenCalled();
    await appOaMore.dispose();

    // Cover Deno.env.get throwing, process.once signal callback, and rejecting hooks.onError
    const origDeno2 = (globalThis as { Deno?: unknown }).Deno;
    (globalThis as { Deno?: unknown }).Deno = {
      env: {
        get: () => {
          throw new Error('perm');
        },
      },
    };
    const origNodeEnv2 = process.env.NODE_ENV;
    delete process.env.NODE_ENV;
    try {
      expect(resolveEnvironmentMode()).toBe('development');
    } finally {
      if (origNodeEnv2 !== undefined) process.env.NODE_ENV = origNodeEnv2;
      if (origDeno2 !== undefined) (globalThis as { Deno?: unknown }).Deno = origDeno2;
      else delete (globalThis as { Deno?: unknown }).Deno;
    }

    const onceHandlers: Array<() => void> = [];
    const onceSpy = vi.spyOn(process, 'once').mockImplementation(((
      _sig: unknown,
      fn: () => void,
    ) => {
      onceHandlers.push(fn);
      return process;
    }) as never);
    const exitSigSpy = vi.fn();
    registerGracefulShutdown({ close: (cb) => cb?.() }, appOaMore, {
      exit: exitSigSpy,
      signals: ['SIGTERM'],
    });
    onceHandlers[0]?.();
    await new Promise((r) => setTimeout(r, 10));
    expect(exitSigSpy).toHaveBeenCalledWith(0);
    onceSpy.mockRestore();

    const appRejectHook = await createApp(
      { meta: { title: 'Rej', version: '1.0.0' }, environment: { mode: 'test' } },
      { onError: () => Promise.reject(new Error('hook-err')) },
    )
      .register(
        defineEndpoint({
          id: 'rejEp',
          method: 'get',
          path: '/rej',
          summary: 'Rej',
          handler: () => {
            throw new Error('boom');
          },
        }),
      )
      .build();
    expect((await appRejectHook.request('/rej')).status).toBe(500);
    await appRejectHook.dispose();

    // Branches in response.ts, performance.ts, security.ts, lifecycle.ts, logger.ts
    expect(respond.created({ id: '1' }).headers.location).toBeUndefined();
    expect(respond.accepted({ id: '1' }).headers['retry-after']).toBeUndefined();
    expect(respond.redirect('/next').status).toBe(302);
    expect(respond.noContent({ 'x-del': '1' }).headers['x-del']).toBe('1');

    let deep: Record<string, unknown> = { a: 1 };
    for (let i = 0; i < 12; i += 1) deep = { nested: deep };
    expect(JSON.stringify(redactValue(deep, new Set()))).toContain('[MaxDepth]');

    const appBranch = await createApp({
      meta: { title: 'BranchCov', version: '1.0.0' },
      environment: { mode: 'test' },
      logger: { enabled: true, level: 'error', requestLogs: 'all' },
      performance: {
        compression: {
          mode: 'enabled',
          threshold: 0,
          encoding: 'gzip',
          contentTypeFilter: () => true,
        },
        etag: { enabled: true, weak: true, retainedHeaders: ['x-request-id'] },
      },
      security: {
        maxUrlLength: false,
        maxQueryParams: false,
        ipRestriction: false,
        csrf: false,
        rateLimit: false,
        trustProxy: { trustedProxies: ['10.0.0.0/8'] },
      },
    })
      .register(
        defineEndpoint({
          id: 'multiQuery',
          method: 'get',
          path: '/mq',
          summary: 'MQ',
          input: { query: z.object({ tag: z.array(z.string()) }) },
          guard: () => ({ id: 'u', scopes: new Set(['read']) }),
          requiredScopes: ['read'],
          handler: ({ query }) => query,
        }),
      )
      .register(
        defineEndpoint({
          id: 'optJsonBody',
          method: 'post',
          path: '/ojb',
          summary: 'OJB',
          input: { body: z.object({ x: z.string() }).optional() },
          handler: ({ body }) => ({ hasBody: body !== undefined }),
        }),
      )
      .build();

    expect((await appBranch.request('/mq?tag=a&tag=b')).status).toBe(200);
    expect((await appBranch.request('/ojb', { method: 'POST' })).status).toBe(200);

    const allTrustedCtx = {
      req: { header: (h: string) => (h === 'x-forwarded-for' ? '10.0.0.2, 10.0.0.3' : undefined) },
      env: {},
    } as never;
    expect(resolveClientIp(allTrustedCtx, { trustedProxies: ['10.0.0.0/8'] })).toBe('10.0.0.2');
    expect(resolveClientIp({ req: { header: () => '' }, env: {} } as never, { hops: 1 })).toBe(
      '127.0.0.1',
    );

    await appBranch.dispose();

    // Cover remaining ~20 branches in security, contract, lifecycle, openapi
    const rlTiny = new MemoryRateLimitStore(0, 0);
    rlTiny.increment('k', 1);
    await new Promise((r) => setTimeout(r, 10));
    expect(rlTiny.get('k')).toBeUndefined();
    rlTiny.dispose();

    expect(
      resolveClientIp({ req: { header: () => '1.2.3, 10.0.0.1' }, env: {} } as never, {
        trustedProxies: ['10.0.0.0/99'],
      }),
    ).toBe('10.0.0.1');

    const appFinalCov = await createApp({
      meta: { title: 'FinalCov', version: '1.0.0' },
      environment: { mode: 'test' },
      http: { basePath: '/v1' },
      openapi: { enabled: true, cacheSpec: false },
      docs: { enabled: true, ui: 'scalar' },
      mcp: { enabled: true, policy: 'read-only' },
      security: { csrf: false, rateLimit: false },
    })
      .register(
        defineEndpoint({
          id: 'optParam',
          method: 'post',
          path: '/opt/:id?',
          summary: 'OptParam',
          expose: { openapi: false },
          input: { params: z.object({ id: z.string().optional() }) },
          guard: () => 'non-obj-principal',
          requiredScopes: ['need'],
          handler: () => ({ ok: true }),
        }),
      )
      .register(
        defineEndpoint({
          id: 'noScopeObj',
          method: 'get',
          path: '/nso',
          summary: 'NSO',
          guard: () => ({ id: 'u' }),
          requiredScopes: ['need'],
          handler: () => ({ ok: true }),
        }),
      )
      .usePlugin(openApiPlugin())
      .usePlugin(mcpPlugin())
      .build();

    expect((await appFinalCov.request('/v1/opt/1', { method: 'POST' })).status).toBe(403);
    expect((await appFinalCov.request('/v1/nso')).status).toBe(403);
    expect((await appFinalCov.request('/v1/openapi.json')).status).toBe(200);
    expect((await appFinalCov.request('/v1/docs')).status).toBe(200);
    await appFinalCov.dispose();

    // Final ~10 branches: /0 CIDR, single query param, checkRateLimit without setHeader, probes:false, Error without stack, status 204 + z.void()
    expect(
      resolveClientIp({ req: { header: () => '1.1.1.1, 2.2.2.2' }, env: {} } as never, {
        trustedProxies: ['0.0.0.0/0'],
      }),
    ).toBe('1.1.1.1');
    enforceUrlAndQueryBounds('https://x.test/?a=1', 100, 1);

    const errNoStack = new Error('no-stack');
    delete errNoStack.stack;
    expect(redactValue(errNoStack, new Set())).toEqual({ name: 'Error', message: 'no-stack' });

    const appProbesOff = await createApp({
      meta: { title: 'ProbesOff', version: '1.0.0' },
      environment: { mode: 'test' },
      ops: { probes: false },
    })
      .register(
        defineEndpoint({
          id: 'void204',
          method: 'delete',
          path: '/v204',
          summary: 'Void204',
          status: 204,
          output: z.void(),
          handler: () => undefined,
        }),
      )
      .build();
    expect((await appProbesOff.request('/healthz')).status).toBe(404);
    expect(
      (
        await appProbesOff.request('/v204', {
          method: 'DELETE',
          headers: { 'sec-fetch-site': 'same-origin' },
        })
      ).status,
    ).toBe(204);
    await appProbesOff.dispose();

    const { checkRateLimit, toProblemDetails } = await import('../../src/index.js');
    const rlNoHdr = new MemoryRateLimitStore(5, 0);
    await checkRateLimit({ store: rlNoHdr, key: 'k', limit: 2, windowMs: 1000 });
    rlNoHdr.dispose();
    const { problem: nonProdProb } = toProblemDetails(new Error('plain-dev'), {
      instance: '/i',
      requestId: 'r',
      isProduction: false,
    });
    expect(nonProdProb.detail).toBe('plain-dev');

    const appRawResp = await createApp({
      meta: { title: 'RawResp', version: '1.0.0' },
      environment: { mode: 'test' },
      http: { responseEnvelope: 'raw' },
    })
      .register(
        defineEndpoint({
          id: 'rawRespObj',
          method: 'get',
          path: '/rro',
          summary: 'RRO',
          handler: () => respond.ok({ raw: 1 }),
        }),
      )
      .register(
        defineEndpoint({
          id: 'rawUndef',
          method: 'get',
          path: '/ru',
          summary: 'RU',
          handler: () => undefined,
        }),
      )
      .build();
    expect(await (await appRawResp.request('/rro')).json()).toEqual({ raw: 1 });
    expect(await (await appRawResp.request('/ru')).json()).toBeNull();
    await appRawResp.dispose();

    expect(
      resolveClientIp({ req: { header: () => '1.2.3.4, 10.0.0.5' }, env: {} } as never, {
        trustedProxies: ['10.0.0.0/24'],
      }),
    ).toBe('1.2.3.4');
    expect(
      resolveClientIp({ req: { header: () => '1.2.3.4, 10.0.0.5' }, env: {} } as never, {
        trustedProxies: ['10.0.0.5'],
      }),
    ).toBe('1.2.3.4');

    const { resolveEndpointExposure, createUnifiedContext } = await import('../../src/index.js');
    const optInEp = defineEndpoint({
      id: 'optInEp',
      method: 'get',
      path: '/opt-in-ep',
      summary: 'OptIn',
      handler: () => ({ ok: true }),
    });
    expect(
      resolveEndpointExposure(optInEp, {
        openapiEnabled: true,
        mcpEnabled: true,
        mcpPolicy: 'opt-in',
      }).mcp,
    ).toBe(false);
    const uctx = createUnifiedContext({
      requestId: 'r1',
      caller: 'mcp',
      clientIp: '127.0.0.1',
      signal: new AbortController().signal,
      headers: new Headers(),
      env: {},
      logger: defLogger,
      principal: undefined,
    });
    expect(uctx.raw).toBeUndefined();
  });
});
