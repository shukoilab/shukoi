import { describe, expectTypeOf, it } from 'vitest';
import { z } from 'zod';
import {
  createApp,
  defineEndpoint,
  type McpSessionStore,
  type RateLimitStore,
  respond,
  type ShukoiResponse,
} from '../../src/index.js';

describe('Static type inference', () => {
  it('infers input, envSchema, principal, and respond.* types', () => {
    const envSchema = z.object({ DB_URL: z.string() });

    const endpoint = defineEndpoint({
      id: 'typedTest',
      method: 'post',
      path: '/items/:id',
      summary: 'Typed',
      input: {
        params: z.object({ id: z.string() }),
        query: z.object({ limit: z.coerce.number() }),
        body: z.object({ active: z.boolean() }),
      },
      output: z.object({ ok: z.boolean() }),
      guard: () => ({ userId: 'u1', scopes: ['write'] }),
      handler: (input, ctx) => {
        expectTypeOf(input.params.id).toBeString();
        expectTypeOf(input.query.limit).toBeNumber();
        expectTypeOf(input.body.active).toBeBoolean();
        expectTypeOf(ctx.principal.userId).toBeString();
        return respond.ok({ ok: true });
      },
    });

    const app = createApp({
      meta: { title: 'Typed', version: '1.0.0' },
      environment: { mode: 'test', envSchema },
    }).register(endpoint);

    expectTypeOf(app.config.meta.title).toBeString();
    expectTypeOf(respond.ok({ a: 1 })).toEqualTypeOf<ShukoiResponse<{ a: number }>>();
    expectTypeOf<RateLimitStore>().toHaveProperty('increment');
    expectTypeOf<McpSessionStore>().toHaveProperty('get');
  });
});
