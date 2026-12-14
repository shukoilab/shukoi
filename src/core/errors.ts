import type { ZodError } from 'zod';

/**
 * Canonical startup contract error codes emitted before serving requests.
 *
 * @purpose Deterministic fail-fast error taxonomy for configuration, schema, and runtime invariants.
 * @invariants Every code maps 1:1 to a documented remediation in PRD Section 6.5.
 */
export type StartupErrorCode =
  | 'ERR_INVALID_CONFIG'
  | 'ERR_INVALID_ENV'
  | 'ERR_UNSAFE_PROD_CONFIG'
  | 'ERR_DUPLICATE_ENDPOINT_ID'
  | 'ERR_INVALID_ENDPOINT_ID'
  | 'ERR_ROUTE_PARAM_MISMATCH'
  | 'ERR_UPPERCASE_HEADER_KEY'
  | 'ERR_MCP_KEY_COLLISION'
  | 'ERR_UNSERIALIZABLE_SCHEMA'
  | 'ERR_INVALID_204_OUTPUT'
  | 'ERR_APP_SEALED'
  | 'ERR_UNSUPPORTED_STATEFUL_MCP_RUNTIME'
  | 'ERR_MISSING_PEER_DEPENDENCY';

/**
 * Thrown during `createApp()`, `register()`, or `build()` when a contract invariant fails.
 *
 * @purpose Fail fast at startup with actionable remediation rather than failing mid-request.
 */
export class StartupContractError extends Error {
  readonly code: StartupErrorCode;
  readonly remediation: string;
  readonly details?: Record<string, unknown>;

  constructor(
    code: StartupErrorCode,
    message: string,
    remediation: string,
    details?: Record<string, unknown>,
  ) {
    super(`[${code}] ${message} Remediation: ${remediation}`);
    this.name = 'StartupContractError';
    this.code = code;
    this.remediation = remediation;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

/**
 * Structured field-level validation issue included in RFC 9457 `422` responses.
 */
export interface ValidationIssue {
  readonly location: 'params' | 'query' | 'headers' | 'body' | 'env';
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

/**
 * RFC 9457 Problem Details JSON payload.
 */
export interface ProblemDetails {
  readonly ok: false;
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly code: string;
  readonly detail: string;
  readonly instance: string;
  readonly requestId: string;
  readonly timestamp: string;
  readonly issues?: readonly ValidationIssue[];
}

export interface AppErrorOptions {
  readonly status: number;
  readonly code: string;
  readonly title: string;
  readonly detail?: string;
  readonly type?: string;
  readonly headers?: Record<string, string>;
  readonly issues?: readonly ValidationIssue[];
  readonly exposeDetail?: boolean;
  readonly cause?: unknown;
}

const ERROR_TYPE_BASE = 'https://shukoi.dev/errors';

/**
 * Base operational error class mapped deterministically to RFC 9457 HTTP responses and MCP errors.
 *
 * @purpose Unified error hierarchy across HTTP and MCP transports with safe production redaction.
 * @invariants 5xx errors redact `detail` in production unless `exposeDetail: true` is set explicitly.
 */
export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly type: string;
  readonly title: string;
  readonly detail: string;
  readonly headers: Record<string, string>;
  readonly issues?: readonly ValidationIssue[];
  readonly exposeDetail: boolean;

  constructor(options: AppErrorOptions) {
    super(
      options.detail ?? options.title,
      options.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = 'AppError';
    this.status = options.status;
    this.code = options.code;
    this.title = options.title;
    this.detail = options.detail ?? options.title;
    this.type =
      options.type ?? `${ERROR_TYPE_BASE}/${options.code.toLowerCase().replace(/_/g, '-')}`;
    this.headers = options.headers ? { ...options.headers } : {};
    if (options.issues !== undefined) {
      this.issues = options.issues;
    }
    this.exposeDetail = options.exposeDetail ?? options.status < 500;
  }
}

export class BadRequestError extends AppError {
  constructor(detail = 'Malformed or invalid request.', headers?: Record<string, string>) {
    super({
      status: 400,
      code: 'ERR_BAD_REQUEST',
      title: 'Bad Request',
      detail,
      type: `${ERROR_TYPE_BASE}/bad-request`,
      ...(headers ? { headers } : {}),
    });
    this.name = 'BadRequestError';
  }
}

export class UnauthorizedError extends AppError {
  constructor(detail = 'Authentication required.', wwwAuthenticate?: string) {
    super({
      status: 401,
      code: 'ERR_UNAUTHORIZED',
      title: 'Unauthorized',
      detail,
      type: `${ERROR_TYPE_BASE}/unauthorized`,
      ...(wwwAuthenticate ? { headers: { 'www-authenticate': wwwAuthenticate } } : {}),
    });
    this.name = 'UnauthorizedError';
  }
}

export class ForbiddenError extends AppError {
  constructor(detail = 'Access denied.') {
    super({
      status: 403,
      code: 'ERR_FORBIDDEN',
      title: 'Forbidden',
      detail,
      type: `${ERROR_TYPE_BASE}/forbidden`,
    });
    this.name = 'ForbiddenError';
  }
}

export class NotFoundError extends AppError {
  constructor(detail = 'Resource not found.') {
    super({
      status: 404,
      code: 'ERR_NOT_FOUND',
      title: 'Not Found',
      detail,
      type: `${ERROR_TYPE_BASE}/not-found`,
    });
    this.name = 'NotFoundError';
  }
}

export class MethodNotAllowedError extends AppError {
  constructor(allow: readonly string[], detail = 'HTTP method not allowed for this route.') {
    super({
      status: 405,
      code: 'ERR_METHOD_NOT_ALLOWED',
      title: 'Method Not Allowed',
      detail,
      type: `${ERROR_TYPE_BASE}/method-not-allowed`,
      headers: allow.length > 0 ? { allow: allow.join(', ') } : {},
    });
    this.name = 'MethodNotAllowedError';
  }
}

export class TimeoutError extends AppError {
  constructor(detail = 'Request execution timed out.', status: 408 | 504 = 408) {
    super({
      status,
      code: 'ERR_TIMEOUT',
      title: status === 504 ? 'Gateway Timeout' : 'Request Timeout',
      detail,
      type: `${ERROR_TYPE_BASE}/timeout`,
      exposeDetail: true,
    });
    this.name = 'TimeoutError';
  }
}

export class ConflictError extends AppError {
  constructor(detail = 'Resource state conflict.') {
    super({
      status: 409,
      code: 'ERR_CONFLICT',
      title: 'Conflict',
      detail,
      type: `${ERROR_TYPE_BASE}/conflict`,
    });
    this.name = 'ConflictError';
  }
}

export class PayloadTooLargeError extends AppError {
  constructor(maxBytes?: number) {
    const detail =
      maxBytes !== undefined
        ? `Request payload exceeds the maximum allowed size of ${maxBytes} bytes.`
        : 'Request payload exceeds the maximum allowed size.';
    super({
      status: 413,
      code: 'ERR_PAYLOAD_TOO_LARGE',
      title: 'Payload Too Large',
      detail,
      type: `${ERROR_TYPE_BASE}/payload-too-large`,
    });
    this.name = 'PayloadTooLargeError';
  }
}

export class UnsupportedMediaTypeError extends AppError {
  constructor(expected?: string) {
    const detail = expected
      ? `Unsupported Content-Type. Expected ${expected}.`
      : 'Unsupported Content-Type.';
    super({
      status: 415,
      code: 'ERR_UNSUPPORTED_MEDIA_TYPE',
      title: 'Unsupported Media Type',
      detail,
      type: `${ERROR_TYPE_BASE}/unsupported-media-type`,
    });
    this.name = 'UnsupportedMediaTypeError';
  }
}

export class ValidationError extends AppError {
  constructor(issues: readonly ValidationIssue[], detail?: string) {
    const resolvedDetail =
      detail ??
      `Request input validation failed on ${issues.length} ${issues.length === 1 ? 'field' : 'fields'}.`;
    super({
      status: 422,
      code: 'ERR_VALIDATION',
      title: 'Unprocessable Entity',
      detail: resolvedDetail,
      type: `${ERROR_TYPE_BASE}/validation-failed`,
      issues,
    });
    this.name = 'ValidationError';
  }
}

export interface RateLimitErrorOptions {
  readonly limit: number;
  readonly remaining: number;
  readonly resetEpochSec: number;
  readonly retryAfterSec: number;
}

export class RateLimitError extends AppError {
  constructor(options: RateLimitErrorOptions) {
    super({
      status: 429,
      code: 'ERR_RATE_LIMITED',
      title: 'Too Many Requests',
      detail: `Rate limit exceeded. Retry after ${options.retryAfterSec} seconds.`,
      type: `${ERROR_TYPE_BASE}/rate-limited`,
      headers: {
        'retry-after': String(options.retryAfterSec),
        'ratelimit-limit': String(options.limit),
        'ratelimit-remaining': String(options.remaining),
        'ratelimit-reset': String(options.resetEpochSec),
      },
    });
    this.name = 'RateLimitError';
  }
}

export class InternalError extends AppError {
  constructor(detail = 'An unexpected internal error occurred.', cause?: unknown) {
    super({
      status: 500,
      code: 'ERR_INTERNAL',
      title: 'Internal Server Error',
      detail,
      type: `${ERROR_TYPE_BASE}/internal-error`,
      exposeDetail: false,
      cause,
    });
    this.name = 'InternalError';
  }
}

export class ServiceUnavailableError extends AppError {
  constructor(detail = 'Service temporarily unavailable.', retryAfterSec?: number) {
    super({
      status: 503,
      code: 'ERR_SERVICE_UNAVAILABLE',
      title: 'Service Unavailable',
      detail,
      type: `${ERROR_TYPE_BASE}/service-unavailable`,
      exposeDetail: true,
      ...(retryAfterSec !== undefined ? { headers: { 'retry-after': String(retryAfterSec) } } : {}),
    });
    this.name = 'ServiceUnavailableError';
  }
}

/**
 * Converts a Zod v4 validation error into a canonical `ValidationError` (422).
 */
export function zodErrorToValidationError(
  error: ZodError,
  location: ValidationIssue['location'],
): ValidationError {
  const issues: ValidationIssue[] = error.issues.map((issue) => ({
    location,
    path: issue.path.length > 0 ? issue.path.map(String).join('.') : location,
    code: issue.code,
    message: issue.message,
  }));
  return new ValidationError(issues);
}

/**
 * Normalizes any thrown value into a canonical `AppError` without leaking internal details in production.
 */
export function normalizeToAppError(error: unknown): AppError {
  if (error instanceof AppError) {
    return error;
  }
  if (error instanceof Error) {
    const maybeStatus = (error as { status?: unknown }).status;
    if (typeof maybeStatus === 'number' && maybeStatus >= 400 && maybeStatus < 600) {
      if (maybeStatus === 400) return new BadRequestError(error.message);
      if (maybeStatus === 401) return new UnauthorizedError(error.message);
      if (maybeStatus === 403) return new ForbiddenError(error.message);
      if (maybeStatus === 404) return new NotFoundError(error.message);
      if (maybeStatus === 408 || maybeStatus === 504) {
        return new TimeoutError(error.message, maybeStatus);
      }
      if (maybeStatus === 413) return new PayloadTooLargeError();
      if (maybeStatus === 415) return new UnsupportedMediaTypeError();
      if (maybeStatus === 429) {
        return new RateLimitError({ limit: 0, remaining: 0, resetEpochSec: 0, retryAfterSec: 60 });
      }
      if (maybeStatus === 503) return new ServiceUnavailableError(error.message);
    }
    return new InternalError(error.message, error);
  }
  return new InternalError('An unexpected internal error occurred.', error);
}

/**
 * Serializes any error into an RFC 9457 Problem Details object.
 */
export function toProblemDetails(
  error: unknown,
  context: {
    readonly instance: string;
    readonly requestId: string;
    readonly isProduction: boolean;
    readonly timestamp?: string;
  },
): { readonly problem: ProblemDetails; readonly appError: AppError } {
  const appError = normalizeToAppError(error);
  const redactDetail = context.isProduction && appError.status >= 500 && !appError.exposeDetail;
  const detail = redactDetail ? 'An unexpected internal error occurred.' : appError.detail;
  const problem: ProblemDetails = {
    ok: false,
    type: appError.type,
    title: appError.title,
    status: appError.status,
    code: appError.code,
    detail,
    instance: context.instance,
    requestId: context.requestId,
    timestamp: context.timestamp ?? new Date().toISOString(),
    ...(appError.issues !== undefined ? { issues: appError.issues } : {}),
  };
  return { problem, appError };
}

/**
 * Formats an error into an MCP-compatible `CallToolResult` error payload.
 */
export function toMcpErrorResult(
  error: unknown,
  context: { readonly requestId: string; readonly isProduction: boolean },
): {
  isError: true;
  content: Array<{ type: 'text'; text: string }>;
} {
  const { problem } = toProblemDetails(error, {
    instance: 'mcp://tools/call',
    requestId: context.requestId,
    isProduction: context.isProduction,
  });
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(problem) }],
  };
}
