import type { Context } from 'hono';

export interface PaginationMeta {
  readonly page: number;
  readonly pageSize: number;
  readonly totalItems: number;
  readonly totalPages: number;
  readonly hasNextPage: boolean;
}

export interface ResponseMeta {
  readonly requestId: string;
  readonly timestamp: string;
  readonly pagination?: PaginationMeta;
}

export interface SuccessEnvelope<TData = unknown> {
  readonly ok: true;
  readonly status: 200 | 201 | 202;
  readonly data: TData;
  readonly meta: ResponseMeta;
}

export interface ResponseOptions {
  readonly headers?: Record<string, string>;
  readonly etag?: string;
  readonly cacheControl?: string;
}

const SHUKOI_RESPONSE_BRAND = Symbol.for('shukoi.response');

export interface ShukoiResponse<TData = unknown> {
  readonly [SHUKOI_RESPONSE_BRAND]: true;
  readonly kind: 'json' | 'no-content' | 'redirect';
  readonly status: 200 | 201 | 202 | 204 | 301 | 302 | 307 | 308;
  readonly data?: TData;
  readonly location?: string;
  readonly pagination?: PaginationMeta;
  readonly headers: Record<string, string>;
}

function buildHeaders(options?: ResponseOptions): Record<string, string> {
  const headers: Record<string, string> = options?.headers ? { ...options.headers } : {};
  if (options?.etag !== undefined) {
    headers.etag = options.etag;
  }
  if (options?.cacheControl !== undefined) {
    headers['cache-control'] = options.cacheControl;
  }
  return headers;
}

/**
 * Type-safe response builders for standardized enterprise HTTP status codes and headers.
 *
 * @purpose Eliminates manual status/header boilerplate and prevents Hono v5 `c.json(undefined)` errors.
 */
export const respond = {
  ok<TData>(data: TData, options?: ResponseOptions): ShukoiResponse<TData> {
    return {
      [SHUKOI_RESPONSE_BRAND]: true,
      kind: 'json',
      status: 200,
      data,
      headers: buildHeaders(options),
    };
  },

  created<TData>(data: TData, location?: string, options?: ResponseOptions): ShukoiResponse<TData> {
    const headers = buildHeaders(options);
    if (location !== undefined) {
      headers.location = location;
    }
    return {
      [SHUKOI_RESPONSE_BRAND]: true,
      kind: 'json',
      status: 201,
      data,
      headers,
    };
  },

  accepted<TData>(
    data: TData,
    retryAfterSec?: number,
    location?: string,
    options?: ResponseOptions,
  ): ShukoiResponse<TData> {
    const headers = buildHeaders(options);
    if (retryAfterSec !== undefined) {
      headers['retry-after'] = String(retryAfterSec);
    }
    if (location !== undefined) {
      headers.location = location;
    }
    return {
      [SHUKOI_RESPONSE_BRAND]: true,
      kind: 'json',
      status: 202,
      data,
      headers,
    };
  },

  paginated<TData>(
    data: TData,
    pagination: PaginationMeta,
    options?: ResponseOptions,
  ): ShukoiResponse<TData> {
    return {
      [SHUKOI_RESPONSE_BRAND]: true,
      kind: 'json',
      status: 200,
      data,
      pagination,
      headers: buildHeaders(options),
    };
  },

  noContent(headers?: Record<string, string>): ShukoiResponse<void> {
    return {
      [SHUKOI_RESPONSE_BRAND]: true,
      kind: 'no-content',
      status: 204,
      headers: headers ? { ...headers } : {},
    };
  },

  redirect(url: string, status: 301 | 302 | 307 | 308 = 302): ShukoiResponse<void> {
    return {
      [SHUKOI_RESPONSE_BRAND]: true,
      kind: 'redirect',
      status,
      location: url,
      headers: {},
    };
  },
};

export function isShukoiResponse(value: unknown): value is ShukoiResponse<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    SHUKOI_RESPONSE_BRAND in value &&
    (value as ShukoiResponse<unknown>)[SHUKOI_RESPONSE_BRAND] === true
  );
}

/**
 * Serializes a handler return value into an HTTP Response honoring `204`, `3xx`, and envelope rules.
 */
export function sendEnvelopeResponse(
  c: Context,
  result: unknown,
  options: {
    readonly requestId: string;
    readonly defaultStatus: 200 | 201 | 202 | 204;
    readonly responseEnvelope: 'standard' | 'raw';
    readonly defaultCacheControl?: string;
    readonly timestamp?: string;
  },
): Response {
  if (result instanceof Response) {
    return result;
  }

  if (isShukoiResponse(result)) {
    for (const [k, v] of Object.entries(result.headers)) {
      c.header(k, v);
    }
    if (options.defaultCacheControl !== undefined && !result.headers['cache-control']) {
      c.header('cache-control', options.defaultCacheControl);
    }
    if (result.kind === 'no-content' || result.status === 204) {
      return c.body(null, 204);
    }
    if (result.kind === 'redirect' && result.location !== undefined) {
      return c.redirect(result.location, result.status as 301 | 302 | 307 | 308);
    }
    if (options.responseEnvelope === 'raw') {
      return c.json(result.data as object, result.status as 200 | 201 | 202);
    }
    const envelope: SuccessEnvelope<unknown> = {
      ok: true,
      status: result.status as 200 | 201 | 202,
      data: result.data,
      meta: {
        requestId: options.requestId,
        timestamp: options.timestamp ?? new Date().toISOString(),
        ...(result.pagination !== undefined ? { pagination: result.pagination } : {}),
      },
    };
    return c.json(envelope, result.status as 200 | 201 | 202);
  }

  if (options.defaultCacheControl !== undefined) {
    c.header('cache-control', options.defaultCacheControl);
  }

  if (options.defaultStatus === 204) {
    return c.body(null, 204);
  }

  if (options.responseEnvelope === 'raw') {
    return c.json((result ?? null) as object, options.defaultStatus);
  }

  const envelope: SuccessEnvelope<unknown> = {
    ok: true,
    status: options.defaultStatus,
    data: result ?? null,
    meta: {
      requestId: options.requestId,
      timestamp: options.timestamp ?? new Date().toISOString(),
    },
  };
  return c.json(envelope, options.defaultStatus);
}
