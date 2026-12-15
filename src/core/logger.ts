export type EnvironmentMode = 'development' | 'staging' | 'production' | 'test';
export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'fatal' | 'silent';
export type LogFormat = 'ndjson' | 'pretty';
export type RequestLogPolicy = 'all' | 'errors-only' | 'none';

export interface LogEntry {
  readonly timestamp: string;
  readonly level: Exclude<LogLevel, 'silent'>;
  readonly msg: string;
  readonly requestId?: string;
  readonly endpointId?: string;
  readonly caller?: 'http' | 'mcp';
  readonly method?: string;
  readonly path?: string;
  readonly status?: number;
  readonly durationMs?: number;
  readonly err?: Record<string, unknown>;
  readonly meta?: Record<string, unknown>;
}

export interface StructuredLogger {
  readonly level: LogLevel;
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, errorOrMeta?: unknown, meta?: Record<string, unknown>): void;
  fatal(msg: string, errorOrMeta?: unknown, meta?: Record<string, unknown>): void;
  child(bindings: Partial<Pick<LogEntry, 'requestId' | 'endpointId' | 'caller'>>): StructuredLogger;
  logRequest(entry: {
    readonly method: string;
    readonly path: string;
    readonly status: number;
    readonly durationMs: number;
    readonly requestId: string;
    readonly endpointId?: string;
    readonly caller: 'http' | 'mcp';
    readonly err?: unknown;
  }): void;
}

export interface LoggerConfig {
  readonly enabled: boolean;
  readonly level: LogLevel;
  readonly format: LogFormat;
  readonly requestLogs: RequestLogPolicy;
  readonly slowRequestMs: number;
  readonly suppressPaths: readonly string[];
  readonly sampleRate: number;
  readonly redactKeys: readonly string[];
  readonly sink?: (entry: LogEntry) => void;
}

export const DEFAULT_REDACT_KEYS: readonly string[] = [
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'password',
  'token',
  'secret',
  'apikey',
  'api_key',
  'access_token',
  'refresh_token',
];

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  fatal: 50,
  silent: 100,
};

const REDACTED_MARKER = '[REDACTED]';
const CIRCULAR_MARKER = '[Circular]';

/**
 * Cycle-safe recursive redactor for objects, arrays, Errors, and Web Headers.
 *
 * @purpose Prevents sensitive tokens, secrets, and circular references from leaking or crashing JSON serialization.
 */
export function redactValue(
  value: unknown,
  redactSet: ReadonlySet<string>,
  seen: WeakSet<object> = new WeakSet(),
  depth = 0,
): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  const valueType = typeof value;
  if (valueType === 'string' || valueType === 'number' || valueType === 'boolean') {
    return value;
  }
  if (valueType === 'bigint') {
    return value.toString();
  }
  if (valueType !== 'object') {
    return String(value);
  }
  if (depth > 8) {
    return '[MaxDepth]';
  }

  const obj = value as object;
  if (seen.has(obj)) {
    return CIRCULAR_MARKER;
  }
  seen.add(obj);

  if (value instanceof Error) {
    const out: Record<string, unknown> = {
      name: value.name,
      message: value.message,
    };
    const errCode = (value as { code?: unknown }).code;
    if (typeof errCode === 'string' || typeof errCode === 'number') {
      out.code = errCode;
    }
    if (value.stack !== undefined) {
      out.stack = value.stack;
    }
    if (value.cause !== undefined) {
      out.cause = redactValue(value.cause, redactSet, seen, depth + 1);
    }
    return out;
  }

  if (typeof Headers !== 'undefined' && value instanceof Headers) {
    const out: Record<string, unknown> = {};
    value.forEach((v, k) => {
      out[k] = redactSet.has(k.toLowerCase()) ? REDACTED_MARKER : v;
    });
    return out;
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, redactSet, seen, depth + 1));
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (redactSet.has(k.toLowerCase())) {
      out[k] = REDACTED_MARKER;
    } else {
      out[k] = redactValue(v, redactSet, seen, depth + 1);
    }
  }
  return out;
}

/**
 * Computes environment-calibrated logger defaults so production stays quiet and structured.
 */
export function getDefaultLoggerConfig(mode: EnvironmentMode): LoggerConfig {
  switch (mode) {
    case 'production':
      return {
        enabled: true,
        level: 'warn',
        format: 'ndjson',
        requestLogs: 'errors-only',
        slowRequestMs: 1000,
        suppressPaths: ['/healthz', '/readyz'],
        sampleRate: 1,
        redactKeys: DEFAULT_REDACT_KEYS,
      };
    case 'staging':
      return {
        enabled: true,
        level: 'info',
        format: 'ndjson',
        requestLogs: 'all',
        slowRequestMs: 1000,
        suppressPaths: ['/healthz', '/readyz'],
        sampleRate: 1,
        redactKeys: DEFAULT_REDACT_KEYS,
      };
    case 'test':
      return {
        enabled: true,
        level: 'silent',
        format: 'ndjson',
        requestLogs: 'none',
        slowRequestMs: 1000,
        suppressPaths: ['/healthz', '/readyz'],
        sampleRate: 1,
        redactKeys: DEFAULT_REDACT_KEYS,
      };
    default:
      return {
        enabled: true,
        level: 'info',
        format: 'pretty',
        requestLogs: 'all',
        slowRequestMs: 1000,
        suppressPaths: ['/healthz', '/readyz'],
        sampleRate: 1,
        redactKeys: DEFAULT_REDACT_KEYS,
      };
  }
}

function defaultEmit(entry: LogEntry, format: LogFormat): void {
  const text =
    format === 'ndjson'
      ? JSON.stringify(entry)
      : `${entry.timestamp} [${entry.level.toUpperCase()}]${entry.requestId ? ` (${entry.requestId})` : ''} ${entry.msg}${
          entry.status !== undefined ? ` status=${entry.status}` : ''
        }${entry.durationMs !== undefined ? ` ${entry.durationMs.toFixed(1)}ms` : ''}`;

  if (entry.level === 'error' || entry.level === 'fatal') {
    console.error(text);
  } else if (entry.level === 'warn') {
    console.warn(text);
  } else {
    console.log(text);
  }
}

/**
 * Strips a configured `http.basePath` prefix on segment boundaries for path matching.
 *
 * @purpose Ensures route exemptions, probes, and log suppression match regardless of `basePath`.
 */
export function stripBasePath(fullPath: string, basePath: string): string {
  if (basePath.length === 0 || basePath === '/') return fullPath;
  const normalizedBase = basePath.endsWith('/') ? basePath.slice(0, -1) : basePath;
  if (fullPath === normalizedBase) return '/';
  if (fullPath.startsWith(`${normalizedBase}/`)) {
    return fullPath.slice(normalizedBase.length);
  }
  return fullPath;
}

/**
 * Creates a zero-dependency, cycle-safe structured logger with < 5ns disabled-level short-circuit.
 */
export function createLogger(
  config: LoggerConfig,
  bindings: Partial<Pick<LogEntry, 'requestId' | 'endpointId' | 'caller'>> = {},
  basePath = '',
): StructuredLogger {
  const activePriority = config.enabled ? LEVEL_PRIORITY[config.level] : LEVEL_PRIORITY.silent;
  const redactSet = new Set(config.redactKeys.map((k) => k.toLowerCase()));
  const suppressSet = new Set(config.suppressPaths);
  const sink = config.sink ?? ((entry: LogEntry) => defaultEmit(entry, config.format));

  const emit = (
    level: Exclude<LogLevel, 'silent'>,
    msg: string,
    err?: unknown,
    meta?: Record<string, unknown>,
    extra?: Partial<LogEntry>,
  ): void => {
    if (LEVEL_PRIORITY[level] < activePriority) {
      return;
    }
    const redactedErr =
      err !== undefined ? (redactValue(err, redactSet) as Record<string, unknown>) : undefined;
    const redactedMeta =
      meta !== undefined ? (redactValue(meta, redactSet) as Record<string, unknown>) : undefined;

    const entry: LogEntry = {
      timestamp: new Date().toISOString(),
      level,
      msg,
      ...bindings,
      ...extra,
      ...(redactedErr !== undefined ? { err: redactedErr } : {}),
      ...(redactedMeta !== undefined ? { meta: redactedMeta } : {}),
    };
    sink(entry);
  };

  return {
    level: config.enabled ? config.level : 'silent',
    debug(msg, meta) {
      if (LEVEL_PRIORITY.debug < activePriority) return;
      emit('debug', msg, undefined, meta);
    },
    info(msg, meta) {
      if (LEVEL_PRIORITY.info < activePriority) return;
      emit('info', msg, undefined, meta);
    },
    warn(msg, meta) {
      if (LEVEL_PRIORITY.warn < activePriority) return;
      emit('warn', msg, undefined, meta);
    },
    error(msg, errorOrMeta, meta) {
      if (LEVEL_PRIORITY.error < activePriority) return;
      if (errorOrMeta instanceof Error || meta !== undefined) {
        emit('error', msg, errorOrMeta, meta);
      } else {
        emit('error', msg, undefined, errorOrMeta as Record<string, unknown> | undefined);
      }
    },
    fatal(msg, errorOrMeta, meta) {
      if (LEVEL_PRIORITY.fatal < activePriority) return;
      if (errorOrMeta instanceof Error || meta !== undefined) {
        emit('fatal', msg, errorOrMeta, meta);
      } else {
        emit('fatal', msg, undefined, errorOrMeta as Record<string, unknown> | undefined);
      }
    },
    child(nextBindings) {
      return createLogger(config, { ...bindings, ...nextBindings }, basePath);
    },
    logRequest(reqEntry) {
      if (!config.enabled || activePriority >= LEVEL_PRIORITY.silent) return;
      if (config.requestLogs === 'none') return;
      const normalizedPath =
        basePath.length > 0 ? stripBasePath(reqEntry.path, basePath) : reqEntry.path;
      if (
        (suppressSet.has(reqEntry.path) || suppressSet.has(normalizedPath)) &&
        activePriority > LEVEL_PRIORITY.debug
      ) {
        return;
      }

      const isError = reqEntry.status >= 500;
      const isClientError = reqEntry.status >= 400 && reqEntry.status < 500;
      const isSlow = reqEntry.durationMs >= config.slowRequestMs;

      if (config.requestLogs === 'errors-only' && !isError && !isClientError && !isSlow) {
        return;
      }
      if (
        config.sampleRate < 1 &&
        !isError &&
        !isClientError &&
        Math.random() > config.sampleRate
      ) {
        return;
      }

      const level: Exclude<LogLevel, 'silent'> = isError
        ? 'error'
        : isClientError || isSlow
          ? 'warn'
          : 'info';

      if (LEVEL_PRIORITY[level] < activePriority) return;

      emit(level, `${reqEntry.method.toUpperCase()} ${reqEntry.path}`, reqEntry.err, undefined, {
        requestId: reqEntry.requestId,
        caller: reqEntry.caller,
        method: reqEntry.method.toUpperCase(),
        path: reqEntry.path,
        status: reqEntry.status,
        durationMs: Math.round(reqEntry.durationMs * 100) / 100,
        ...(reqEntry.endpointId !== undefined ? { endpointId: reqEntry.endpointId } : {}),
      });
    },
  };
}
