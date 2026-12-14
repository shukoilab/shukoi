import assert from 'node:assert/strict';
import { z } from 'zod';
import { createApp, defineEndpoint, respond } from '../../dist/index.js';

const app = await createApp({
  meta: { title: 'Parity API', version: '1.0.0' },
  environment: { mode: 'test' },
})
  .register(
    defineEndpoint({
      id: 'parityHello',
      method: 'get',
      path: '/parity/:id',
      summary: 'Parity test',
      input: { params: z.object({ id: z.string() }) },
      output: z.object({ id: z.string() }),
      handler: ({ params }) => respond.ok({ id: params.id }),
    }),
  )
  .build();

const res = await app.request('/parity/ok');
assert.equal(res.status, 200);
const json = (await res.json()) as { ok: boolean; data: { id: string } };
assert.equal(json.ok, true);
assert.equal(json.data.id, 'ok');
await app.dispose();
console.log('Runtime parity check passed.');
