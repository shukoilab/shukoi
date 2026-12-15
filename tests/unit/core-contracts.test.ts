import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  AppError,
  BadRequestError,
  ConflictError,
  createApp,
  createLogger,
  defineEndpoint,
  ForbiddenError,
  getDefaultLoggerConfig,
  InternalError,
  MethodNotAllowedError,
  NotFoundError,
  PayloadTooLargeError,
  RateLimitError,
  redactValue,
  resolveEnvironmentMode,
  respond,
  ServiceUnavailableError,
  StartupContractError,
  TimeoutError,
  toMcpErrorResult,
  toProblemDetails,
  UnauthorizedError,
  UnsupportedMediaTypeError,
  ValidationError,
} from '../../src/index.js';

describe('Core contracts, startup validator, envelopes & logger', () => {
  it('executes S1 happy path with standardized 200/201/202/204/302 envelopes', async () => {
    const app = await createApp({
      meta: { title: 'Test API', version: '1.0.0' },
      environment: { mode: 'test' },
    })
      .register(
        defineEndpoint({
          id: 'getUser',
          method: 'get',
          path: '/users/:id',
          summary: 'Get user',
          input: {
            params: z.object({ id: z.string() }),
            query: z.object({ page: z.coerce.number().default(1) }),
          },
          output: z.array(z.object({ id: z.string() })),
          handler: ({ params, query }) =>
            respond.paginated([{ id: params.id }], {
              page: query.page,
              pageSize: 10,
              totalItems: 1,
              totalPages: 1,
              hasNextPage: false,
            }),
        }),
      )
      .register(
        defineEndpoint({
          id: 'createUser',
          method: 'post',
          path: '/users',
          summary: 'Create user',
          status: 201,
          input: {
            body: z.object({ name: z.string().min(1) }),
          },
          output: z.object({ id: z.string(), name: z.string() }),
          handler: ({ body }) => respond.created({ id: 'u1', name: body.name }, '/users/u1'),
        }),
      )
      .register(
        defineEndpoint({
          id: 'queueJob',
          method: 'post',
          path: '/jobs',
          summary: 'Queue job',
          status: 202,
          output: z.object({ jobId: z.string() }),
          handler: () => respond.accepted({ jobId: 'j1' }, 15, '/jobs/j1'),
        }),
      )
      .register(
        defineEndpoint({
          id: 'deleteUser',
          method: 'delete',
          path: '/users/:id',
          summary: 'Delete user',
          status: 204,
          input: { params: z.object({ id: z.string() }) },
          handler: () => respond.noContent(),
        }),
      )
      .register(
        defineEndpoint({
          id: 'legacyRedirect',
          method: 'get',
          path: '/old',
          summary: 'Redirect',
          handler: () => respond.redirect('/users/1', 301),
        }),
      )
      .build();

    const r1 = await app.request('/users/42?page=2');
    expect(r1.status).toBe(200);
    const j1 = (await r1.json()) as { ok: boolean; meta: { pagination: { page: number } } };
    expect(j1.ok).toBe(true);
    expect(j1.meta.pagination.page).toBe(2);

    const r2 = await app.request('/users', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Ada', extraIgnored: true }),
    });
    expect(r2.status).toBe(201);
    expect(r2.headers.get('location')).toBe('/users/u1');

    const r3 = await app.request('/jobs', {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin' },
    });
    expect(r3.status).toBe(202);
    expect(r3.headers.get('retry-after')).toBe('15');

    const r4 = await app.request('/users/42', {
      method: 'DELETE',
      headers: { 'sec-fetch-site': 'same-origin' },
    });
    expect(r4.status).toBe(204);
    expect(await r4.text()).toBe('');

    const r5 = await app.request('/old');
    expect(r5.status).toBe(301);
    expect(r5.headers.get('location')).toBe('/users/1');

    await app.dispose();
  });

  it('validates envSchema and throws ERR_INVALID_ENV on missing env vars', () => {
    const envSchema = z.object({ REQUIRED_SECRET: z.string().min(5) });
    expect(() =>
      createApp({
        meta: { title: 'Env API', version: '1.0.0' },
        environment: { mode: 'test', envSchema },
      }),
    ).toThrowError(StartupContractError);

    try {
      createApp({
        meta: { title: 'Env API', version: '1.0.0' },
        environment: { mode: 'test', envSchema },
      });
    } catch (err) {
      expect((err as StartupContractError).code).toBe('ERR_INVALID_ENV');
    }
  });

  it('enforces all StartupContractError codes at startup', async () => {
    const expectCode = (fn: () => unknown, code: string) => {
      try {
        fn();
        expect.unreachable(`Expected ${code}`);
      } catch (err) {
        expect(err).toBeInstanceOf(StartupContractError);
        expect((err as StartupContractError).code).toBe(code);
      }
    };

    // ERR_INVALID_CONFIG (docs without openapi)
    expectCode(
      () =>
        createApp({
          meta: { title: 'A', version: '1.0.0' },
          docs: { enabled: true },
        }),
      'ERR_INVALID_CONFIG',
    );

    // ERR_INVALID_CONFIG (CORS * + credentials)
    expectCode(
      () =>
        createApp({
          meta: { title: 'A', version: '1.0.0' },
          security: { cors: { origin: '*', credentials: true } },
        }),
      'ERR_INVALID_CONFIG',
    );

    // ERR_UNSAFE_PROD_CONFIG (public docs in production)
    expectCode(
      () =>
        createApp({
          meta: { title: 'A', version: '1.0.0' },
          environment: { mode: 'production' },
          openapi: { enabled: true },
          docs: { enabled: true },
        }),
      'ERR_UNSAFE_PROD_CONFIG',
    );

    // ERR_UNSAFE_PROD_CONFIG (unauthenticated mcp.policy: 'all' in production)
    expectCode(
      () =>
        createApp({
          meta: { title: 'A', version: '1.0.0' },
          environment: { mode: 'production' },
          mcp: { enabled: true, policy: 'all' },
        }),
      'ERR_UNSAFE_PROD_CONFIG',
    );

    const builder = createApp({
      meta: { title: 'B', version: '1.0.0' },
      environment: { mode: 'test' },
      openapi: { enabled: true },
      mcp: { enabled: true, policy: 'all' },
    });

    // ERR_INVALID_ENDPOINT_ID
    expectCode(
      () =>
        builder.register(
          defineEndpoint({
            id: 'bad id!',
            method: 'get',
            path: '/bad',
            summary: 'Bad',
            handler: () => ({}),
          }),
        ),
      'ERR_INVALID_ENDPOINT_ID',
    );

    // ERR_ROUTE_PARAM_MISMATCH
    expectCode(
      () =>
        builder.register(
          defineEndpoint({
            id: 'mismatch',
            method: 'get',
            path: '/items/:id',
            summary: 'Mismatch',
            input: { params: z.object({ other: z.string() }) },
            handler: () => ({}),
          }),
        ),
      'ERR_ROUTE_PARAM_MISMATCH',
    );

    // ERR_UPPERCASE_HEADER_KEY
    expectCode(
      () =>
        builder.register(
          defineEndpoint({
            id: 'upperHeader',
            method: 'get',
            path: '/hdr',
            summary: 'Header',
            input: { headers: z.object({ 'X-Custom': z.string() }) },
            handler: () => ({}),
          }),
        ),
      'ERR_UPPERCASE_HEADER_KEY',
    );

    // ERR_INVALID_204_OUTPUT
    expectCode(
      () =>
        builder.register(
          defineEndpoint({
            id: 'bad204',
            method: 'delete',
            path: '/bad204',
            summary: 'Bad 204',
            status: 204,
            output: z.object({ ok: z.boolean() }),
            handler: () => ({ ok: true }),
          }),
        ),
      'ERR_INVALID_204_OUTPUT',
    );

    // ERR_MCP_KEY_COLLISION
    expectCode(
      () =>
        builder.register(
          defineEndpoint({
            id: 'collide',
            method: 'post',
            path: '/collide/:id',
            summary: 'Collide',
            input: {
              params: z.object({ id: z.string() }),
              body: z.object({ id: z.string() }),
            },
            handler: () => ({}),
          }),
        ),
      'ERR_MCP_KEY_COLLISION',
    );

    // ERR_UNSERIALIZABLE_SCHEMA
    expectCode(
      () =>
        builder.register(
          defineEndpoint({
            id: 'unserializable',
            method: 'post',
            path: '/unserializable',
            summary: 'Unserializable',
            input: { body: z.object({ createdAt: z.date() }) },
            handler: () => ({}),
          }),
        ),
      'ERR_UNSERIALIZABLE_SCHEMA',
    );

    // ERR_DUPLICATE_ENDPOINT_ID
    builder.register(
      defineEndpoint({
        id: 'dup',
        method: 'get',
        path: '/dup',
        summary: 'Dup',
        handler: () => ({}),
      }),
    );
    expectCode(
      () =>
        builder.register(
          defineEndpoint({
            id: 'dup',
            method: 'get',
            path: '/dup2',
            summary: 'Dup2',
            handler: () => ({}),
          }),
        ),
      'ERR_DUPLICATE_ENDPOINT_ID',
    );

    // ERR_APP_SEALED
    const sealedApp = await builder.build();
    expectCode(
      () =>
        builder.register(
          defineEndpoint({
            id: 'afterBuild',
            method: 'get',
            path: '/after',
            summary: 'After',
            handler: () => ({}),
          }),
        ),
      'ERR_APP_SEALED',
    );
    await sealedApp.dispose();
  });

  it('normalizes all RFC 9457 error classes and redacts 5xx details in production', async () => {
    const errors = [
      new BadRequestError(),
      new UnauthorizedError('Need token', 'Bearer'),
      new ForbiddenError(),
      new NotFoundError(),
      new MethodNotAllowedError(['GET', 'POST']),
      new TimeoutError(),
      new ConflictError(),
      new PayloadTooLargeError(1024),
      new UnsupportedMediaTypeError('application/json'),
      new ValidationError([{ location: 'body', path: 'email', code: 'invalid', message: 'Bad' }]),
      new RateLimitError({ limit: 10, remaining: 0, resetEpochSec: 999, retryAfterSec: 5 }),
      new InternalError('secret db connection string'),
      new ServiceUnavailableError('draining', 5),
    ];

    for (const err of errors) {
      const { problem } = toProblemDetails(err, {
        instance: '/test',
        requestId: 'req_1',
        isProduction: true,
      });
      expect(problem.ok).toBe(false);
      expect(problem.status).toBe(err.status);
      if (err instanceof InternalError) {
        expect(problem.detail).not.toContain('secret db');
      }
      const mcpErr = toMcpErrorResult(err, { requestId: 'req_1', isProduction: true });
      expect(mcpErr.isError).toBe(true);
    }

    const app = await createApp({
      meta: { title: 'Err API', version: '1.0.0' },
      environment: { mode: 'test' },
    })
      .register(
        defineEndpoint({
          id: 'createItem',
          method: 'post',
          path: '/items',
          summary: 'Create item',
          input: { body: z.object({ name: z.string().min(3) }) },
          handler: ({ body }) => body,
        }),
      )
      .register(
        defineEndpoint({
          id: 'boom',
          method: 'get',
          path: '/boom',
          summary: 'Boom',
          handler: () => {
            throw new AppError({
              status: 500,
              code: 'ERR_BOOM',
              title: 'Boom',
              detail: 'Sensitive stack detail',
            });
          },
        }),
      )
      .build();

    // 415 Unsupported Media Type
    const r415 = await app.request('/items', {
      method: 'POST',
      headers: { 'content-type': 'text/plain', 'sec-fetch-site': 'same-origin' },
      body: 'hello',
    });
    expect(r415.status).toBe(415);

    // 400 Malformed JSON
    const r400 = await app.request('/items', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{invalid',
    });
    expect(r400.status).toBe(400);

    // 422 Validation Error
    const r422 = await app.request('/items', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'a' }),
    });
    expect(r422.status).toBe(422);

    // 404 Not Found RFC 9457
    const r404 = await app.request('/does-not-exist');
    expect(r404.status).toBe(404);
    expect(r404.headers.get('content-type')).toContain('application/problem+json');

    // 500 Internal Error
    const r500 = await app.request('/boom');
    expect(r500.status).toBe(500);

    await app.dispose();
  });

  it('calibrates logger to production quiet NDJSON, redacts secrets, and handles circular objects', () => {
    const entries: unknown[] = [];
    const prodDefaults = getDefaultLoggerConfig('production');
    expect(prodDefaults.level).toBe('warn');
    expect(prodDefaults.requestLogs).toBe('errors-only');

    const logger = createLogger({
      ...prodDefaults,
      sink: (e) => entries.push(e),
    });

    // Suppressed info & probe logs in production
    logger.info('ignored info');
    logger.logRequest({
      method: 'GET',
      path: '/healthz',
      status: 200,
      durationMs: 1,
      requestId: 'r1',
      caller: 'http',
    });
    expect(entries.length).toBe(0);

    // Emits warn on 4xx/slow and redacts circular + sensitive keys
    const circular: Record<string, unknown> = { authorization: 'Bearer xyz', nested: {} };
    circular.self = circular;
    logger.warn('auth warning', circular);
    expect(entries.length).toBe(1);
    const first = entries[0] as { meta: { authorization: string; self: string } };
    expect(first.meta.authorization).toBe('[REDACTED]');
    expect(first.meta.self).toBe('[Circular]');

    const redacted = redactValue(
      new Headers({ authorization: 'secret', 'x-ok': 'yes' }),
      new Set(['authorization']),
    ) as Record<string, string>;
    expect(redacted.authorization).toBe('[REDACTED]');
    expect(redacted['x-ok']).toBe('yes');
    vi.restoreAllMocks();
  });

  it('defers envSchema on edge, defaults edge mode to production, reads Deno.env at boot, and emits redacted AppError(500) per request', async () => {
    const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const origNodeEnv = process.env.NODE_ENV;
    delete process.env.NODE_ENV;

    try {
      // Simulate Cloudflare Workers with Node.js process polyfill present
      Object.defineProperty(globalThis, 'navigator', {
        value: { userAgent: 'Cloudflare-Workers' },
        configurable: true,
      });

      expect(resolveEnvironmentMode()).toBe('production');

      const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
      const appEdge = await createApp({
        meta: { title: 'Edge API', version: '1.0.0' },
        environment: { envSchema: z.object({ SECRET: z.string().min(4) }) },
        logger: false,
      })
        .register(
          defineEndpoint({
            id: 'secretEcho',
            method: 'get',
            path: '/secret',
            summary: 'Secret',
            handler: (_input, ctx) => ({ secret: ctx.env.SECRET }),
          }),
        )
        .build();
      expect(setIntervalSpy).not.toHaveBeenCalled();
      setIntervalSpy.mockRestore();

      expect(appEdge.config.environment.mode).toBe('production');

      // Valid request binding succeeds and caches in WeakMap
      const binding = { SECRET: 'abcd' };
      const rOk = await appEdge.request('/secret', {}, binding);
      expect(rOk.status).toBe(200);
      expect(((await rOk.json()) as { data: { secret: string } }).data.secret).toBe('abcd');

      // Missing request binding returns redacted 500 ERR_INVALID_ENV (AppError, not StartupContractError leak)
      const rMissing = await appEdge.request('/secret', {}, {});
      expect(rMissing.status).toBe(500);
      const errBody = (await rMissing.json()) as { code: string; detail: string };
      expect(errBody.code).toBe('ERR_INVALID_ENV');
      expect(errBody.detail).toBe('An unexpected internal error occurred.');

      await appEdge.dispose();

      // Simulate Deno eager startup reading Deno.env.toObject()
      Object.defineProperty(globalThis, 'navigator', {
        value: { userAgent: 'Deno/2.1.0' },
        configurable: true,
      });
      const origDeno = (globalThis as { Deno?: unknown }).Deno;
      (globalThis as { Deno?: unknown }).Deno = {
        env: {
          get: () => undefined,
          toObject: () => ({ DENO_TOKEN: 'tok-12345' }),
        },
      };
      try {
        const denoApp = await createApp({
          meta: { title: 'Deno API', version: '1.0.0' },
          environment: { mode: 'test', envSchema: z.object({ DENO_TOKEN: z.string().min(4) }) },
        }).build();
        await denoApp.dispose();
      } finally {
        if (origDeno !== undefined) (globalThis as { Deno?: unknown }).Deno = origDeno;
        else delete (globalThis as { Deno?: unknown }).Deno;
      }
    } finally {
      if (origNodeEnv !== undefined) process.env.NODE_ENV = origNodeEnv;
      if (origNav) Object.defineProperty(globalThis, 'navigator', origNav);
    }
  });
});
