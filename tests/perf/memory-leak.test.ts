import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createApp, defineEndpoint, respond } from '../../src/index.js';
import { mcpPlugin } from '../../src/mcp.js';
import { openApiPlugin } from '../../src/openapi.js';

describe('Heap-stability memory leak gate (1,000 requests)', () => {
  it('retains < 5 MB heap delta across 1,000 HTTP + OpenAPI + stateless MCP requests', async () => {
    const app = await createApp({
      meta: { title: 'Leak Gate API', version: '1.0.0' },
      environment: { mode: 'test' },
      security: { rateLimit: { limit: 5000, windowMs: 60_000 } },
      openapi: { enabled: true },
      mcp: { enabled: true, mode: 'stateless', policy: 'read-only' },
    })
      .register(
        defineEndpoint({
          id: 'ping',
          method: 'get',
          path: '/ping',
          summary: 'Ping',
          output: z.object({ pong: z.boolean() }),
          handler: () => respond.ok({ pong: true }),
        }),
      )
      .usePlugin(openApiPlugin())
      .usePlugin(mcpPlugin())
      .build();

    const mcpPayload = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'ping', arguments: {} },
    });

    // Warmup (including MCP path so JIT/module caches stabilize before baseline)
    for (let i = 0; i < 50; i += 1) {
      await app.request('/ping');
      await app.request('/openapi.json');
      await app.request('/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: mcpPayload,
      });
    }

    const gc = (globalThis as { gc?: () => void }).gc;
    if (gc) {
      gc();
    }
    const baselineHeap = process.memoryUsage().heapUsed;

    for (let i = 0; i < 1000; i += 1) {
      if (i % 3 === 0) {
        await app.request('/ping');
      } else if (i % 3 === 1) {
        await app.request('/openapi.json');
      } else {
        await app.request('/mcp', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: mcpPayload,
        });
      }
    }

    if (gc) {
      gc();
      const finalHeap = process.memoryUsage().heapUsed;
      const deltaMb = (finalHeap - baselineHeap) / (1024 * 1024);
      expect(deltaMb).toBeLessThan(5);
    }

    await app.dispose();
  });
});
