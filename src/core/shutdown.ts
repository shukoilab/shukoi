import type { Context, Hono } from 'hono';
import type { ResolvedAppConfig } from './config.js';

export interface ShutdownCapableServer {
  close?(callback?: (err?: Error) => void): unknown;
  stop?(closeActiveConnections?: boolean): unknown;
  shutdown?(): unknown;
}

export interface ShutdownControllerTarget {
  isDraining(): boolean;
  markDraining(): void;
  dispose?(): Promise<void> | void;
}

export interface RegisterGracefulShutdownOptions {
  readonly abortController?: AbortController;
  readonly onShutdown?: () => Promise<void> | void;
  readonly timeoutMs?: number;
  readonly readinessGraceMs?: number;
  readonly signals?: readonly ('SIGINT' | 'SIGTERM')[];
  readonly exit?: (code: number) => void;
}

/**
 * Registers built-in `/healthz` and `/readyz` Kubernetes/Docker probes onto the Hono app.
 *
 * @purpose Enables zero-downtime rolling deploys and container healthchecks out of the box.
 */
export function registerOperationalProbes(
  app: Hono,
  config: ResolvedAppConfig,
  isDraining: () => boolean,
): void {
  const probes = config.ops.probes;
  if (probes === false || !probes.enabled) return;

  app.get(probes.livenessPath, (c: Context) => {
    const uptimeSec =
      typeof process !== 'undefined' && typeof process.uptime === 'function'
        ? Math.floor(process.uptime())
        : 0;
    return c.json({ ok: true, status: 'healthy', uptimeSec }, 200);
  });

  app.get(probes.readinessPath, async (c: Context) => {
    if (isDraining()) {
      c.header('retry-after', '5');
      return c.json({ ok: false, status: 'not_ready', reason: 'draining' }, 503);
    }

    const checksOut: Record<string, { ok: boolean; detail?: string }> = {};
    let allReady = true;

    for (const [name, fn] of Object.entries(probes.readinessChecks)) {
      try {
        const res = await fn();
        checksOut[name] = res;
        if (!res.ok) allReady = false;
      } catch (err) {
        allReady = false;
        checksOut[name] = {
          ok: false,
          detail: err instanceof Error ? err.message : String(err),
        };
      }
    }

    if (!allReady) {
      return c.json({ ok: false, status: 'not_ready', checks: checksOut }, 503);
    }

    return c.json({ ok: true, status: 'ready', checks: checksOut }, 200);
  });
}

const registeredServers = new WeakSet<object>();

/**
 * Idempotently binds `SIGINT` / `SIGTERM` graceful draining to a Node, Bun, or Deno server.
 *
 * @purpose Immediately flips `/readyz` to `503`, drains active requests, cleans up resources, and prevents zombie processes.
 */
export function registerGracefulShutdown(
  server: ShutdownCapableServer,
  appTarget: ShutdownControllerTarget,
  options: RegisterGracefulShutdownOptions = {},
): () => Promise<void> {
  let shutdownPromise: Promise<void> | undefined;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const readinessGraceMs = options.readinessGraceMs ?? 0;
  const signals = options.signals ?? ['SIGINT', 'SIGTERM'];
  const exitFn =
    options.exit ??
    ((code: number) => {
      if (typeof process !== 'undefined' && typeof process.exit === 'function') {
        process.exit(code);
      }
    });

  const executeShutdown = (): Promise<void> => {
    if (shutdownPromise !== undefined) {
      return shutdownPromise;
    }

    shutdownPromise = (async () => {
      appTarget.markDraining();

      let timedOut = false;
      const deadlineTimer = setTimeout(() => {
        timedOut = true;
        exitFn(1);
      }, timeoutMs);
      (deadlineTimer as { unref?: () => void }).unref?.();

      try {
        if (readinessGraceMs > 0) {
          await new Promise<void>((resolve) => {
            const graceTimer = setTimeout(resolve, readinessGraceMs);
            (graceTimer as { unref?: () => void }).unref?.();
          });
        }

        if (options.abortController) {
          options.abortController.abort();
        }

        if (typeof server.close === 'function') {
          await new Promise<void>((resolve) => {
            try {
              const maybePromise = server.close?.(() => resolve());
              if (maybePromise && typeof (maybePromise as Promise<unknown>).then === 'function') {
                (maybePromise as Promise<unknown>).then(
                  () => resolve(),
                  () => resolve(),
                );
              } else if (server.close && server.close.length === 0) {
                resolve();
              }
            } catch {
              resolve();
            }
          });
        } else if (typeof server.stop === 'function') {
          await server.stop();
        } else if (typeof server.shutdown === 'function') {
          await server.shutdown();
        }

        if (appTarget.dispose) {
          await appTarget.dispose();
        }
        if (options.onShutdown) {
          await options.onShutdown();
        }
      } finally {
        clearTimeout(deadlineTimer);
      }

      if (!timedOut) {
        exitFn(0);
      }
    })();

    return shutdownPromise;
  };

  if (typeof process !== 'undefined' && typeof process.on === 'function') {
    if (!registeredServers.has(server)) {
      registeredServers.add(server);
      for (const sig of signals) {
        process.once(sig, () => {
          void executeShutdown();
        });
      }
    }
  }

  return executeShutdown;
}
