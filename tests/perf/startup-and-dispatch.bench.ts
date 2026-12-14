import { describe, test } from 'vitest';
import { z } from 'zod';
import { createApp, defineEndpoint, respond } from '../../src/index.js';

describe('Startup & dispatch benchmarks', () => {
  test('register and seal 100 endpoints', async ({ bench }) => {
    await bench('100-route startup', async () => {
      const builder = createApp({
        meta: { title: 'Bench API', version: '1.0.0' },
        environment: { mode: 'test' },
        security: { rateLimit: false },
      });

      for (let i = 0; i < 100; i += 1) {
        builder.register(
          defineEndpoint({
            id: `ep_${i}`,
            method: 'get',
            path: `/items/${i}/:id`,
            summary: `Endpoint ${i}`,
            input: { params: z.object({ id: z.string() }) },
            output: z.object({ id: z.string() }),
            handler: ({ params }) => respond.ok({ id: params.id }),
          }),
        );
      }

      const app = await builder.build();
      await app.dispose();
    }).run();
  });

  test('dispatch single GET request', async ({ bench }) => {
    const app = await createApp({
      meta: { title: 'Hot Bench', version: '1.0.0' },
      environment: { mode: 'test' },
      security: { rateLimit: false, headers: false, cors: false, csrf: false },
      performance: { compression: false, etag: false },
    })
      .register(
        defineEndpoint({
          id: 'hot',
          method: 'get',
          path: '/hot',
          summary: 'Hot',
          handler: () => respond.ok({ ok: true }),
        }),
      )
      .build();

    await bench('single GET dispatch', async () => {
      await app.request('/hot');
    }).run();
    await app.dispose();
  });
});
