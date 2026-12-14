import { type ZodObject, type ZodRawShape, type ZodType, z } from 'zod';
import type { UnifiedContext } from './context.js';
import { StartupContractError } from './errors.js';
import type { ShukoiResponse } from './response.js';

export type HttpMethod = 'get' | 'post' | 'put' | 'patch' | 'delete' | 'head' | 'options';
export type BodyContentType =
  | 'application/json'
  | 'multipart/form-data'
  | 'application/x-www-form-urlencoded';

export interface EndpointInputContract<
  TParams extends ZodObject<ZodRawShape> | undefined = ZodObject<ZodRawShape> | undefined,
  TQuery extends ZodObject<ZodRawShape> | undefined = ZodObject<ZodRawShape> | undefined,
  THeaders extends ZodObject<ZodRawShape> | undefined = ZodObject<ZodRawShape> | undefined,
  TBody extends ZodType | undefined = ZodType | undefined,
> {
  readonly params?: TParams;
  readonly query?: TQuery;
  readonly headers?: THeaders;
  readonly body?: TBody;
  readonly contentType?: BodyContentType;
}

type InferOrUndefined<T> = T extends ZodType ? z.infer<T> : undefined;

export type InferEndpointInput<TInput extends EndpointInputContract | undefined> =
  TInput extends EndpointInputContract
    ? {
        params: InferOrUndefined<TInput['params']>;
        query: InferOrUndefined<TInput['query']>;
        headers: InferOrUndefined<TInput['headers']>;
        body: InferOrUndefined<TInput['body']>;
      }
    : {
        params: undefined;
        query: undefined;
        headers: undefined;
        body: undefined;
      };

export type EndpointRateLimitOverride<
  TEnv extends Record<string, unknown> = Record<string, unknown>,
  TPrincipal = unknown,
> =
  | false
  | {
      readonly limit: number;
      readonly windowMs: number;
      readonly keyBy?: 'ip' | 'principal' | ((ctx: UnifiedContext<TEnv, TPrincipal>) => string);
    };

export interface EndpointDefinition<
  TInput extends EndpointInputContract | undefined = EndpointInputContract | undefined,
  TOutput extends ZodType | undefined = ZodType | undefined,
  TEnv extends Record<string, unknown> = Record<string, unknown>,
  TPrincipal = unknown,
> {
  readonly id: string;
  readonly method: HttpMethod;
  readonly path: string;
  readonly summary: string;
  readonly description?: string;
  readonly tags?: readonly string[];
  readonly deprecated?: boolean;
  readonly input?: TInput;
  readonly output?: TOutput;
  readonly status?: 200 | 201 | 202 | 204;
  readonly responses?: Readonly<
    Record<number, { readonly description: string; readonly schema?: ZodType }>
  >;
  readonly responseMode?: 'json' | 'stream' | 'sse' | 'binary';
  readonly guard?: (ctx: UnifiedContext<TEnv, unknown>) => Promise<TPrincipal> | TPrincipal;
  readonly requiredScopes?: readonly string[];
  readonly rateLimit?: EndpointRateLimitOverride<TEnv, TPrincipal>;
  readonly csrf?: false;
  readonly expose?: {
    readonly http?: boolean;
    readonly openapi?: boolean;
    readonly mcp?: boolean;
  };
  readonly handler: (
    input: InferEndpointInput<TInput>,
    ctx: UnifiedContext<TEnv, TPrincipal>,
  ) =>
    | Promise<
        | (TOutput extends ZodType ? z.infer<TOutput> : unknown)
        | ShukoiResponse<TOutput extends ZodType ? z.infer<TOutput> : unknown>
        | Response
        | void
      >
    | (TOutput extends ZodType ? z.infer<TOutput> : unknown)
    | ShukoiResponse<TOutput extends ZodType ? z.infer<TOutput> : unknown>
    | Response
    | void;
}

/**
 * Defines a strongly-typed, single-source-of-truth endpoint contract.
 *
 * @purpose Captures exact generic inference for `input`, `output`, `env`, and `principal` with zero runtime overhead.
 */
export function defineEndpoint<
  TInput extends EndpointInputContract | undefined = undefined,
  TOutput extends ZodType | undefined = undefined,
  TEnv extends Record<string, unknown> = Record<string, unknown>,
  TPrincipal = unknown,
>(
  definition: EndpointDefinition<TInput, TOutput, TEnv, TPrincipal>,
): EndpointDefinition<TInput, TOutput, TEnv, TPrincipal> {
  return Object.freeze(definition);
}

const ENDPOINT_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * Extracts `:param` segment names from a Hono route path.
 */
export function extractPathParams(path: string): string[] {
  const params: string[] = [];
  for (const segment of path.split('/')) {
    if (segment.startsWith(':') && segment.length > 1) {
      const clean = segment.slice(1).replace(/[?+*].*$/, '');
      if (clean.length > 0) {
        params.push(clean);
      }
    }
  }
  return params;
}

/**
 * Converts Hono `:id` path syntax deterministically to OpenAPI `{id}` path syntax.
 */
export function toOpenApiPath(path: string): string {
  return path.replace(/:([a-zA-Z0-9_]+)/g, '{$1}');
}

function isZodVoid(schema: ZodType): boolean {
  const def = (schema as unknown as { _zod?: { def?: { type?: string } } })._zod?.def;
  return def?.type === 'void';
}

function assertSerializableSchema(schema: ZodType, contextLabel: string): void {
  if (isZodVoid(schema)) return;
  try {
    z.toJSONSchema(schema);
  } catch (err) {
    throw new StartupContractError(
      'ERR_UNSERIALIZABLE_SCHEMA',
      `Schema at ${contextLabel} cannot be serialized to JSON Schema: ${err instanceof Error ? err.message : String(err)}`,
      'Replace non-JSON-Schema constructs (z.date(), z.symbol(), z.function(), unannotated .transform()) with JSON-safe schemas such as z.iso.datetime().',
    );
  }
}

/**
 * Determines whether an endpoint is exposed to HTTP, OpenAPI, or MCP using deterministic precedence:
 * Endpoint `expose` > Runtime Feature Flag > Global Policy.
 */
export function resolveEndpointExposure(
  endpoint: EndpointDefinition<
    EndpointInputContract | undefined,
    ZodType | undefined,
    Record<string, unknown>,
    unknown
  >,
  options: {
    readonly openapiEnabled: boolean;
    readonly mcpEnabled: boolean;
    readonly mcpPolicy: 'read-only' | 'opt-in' | 'all';
  },
): { readonly http: boolean; readonly openapi: boolean; readonly mcp: boolean } {
  const http = endpoint.expose?.http ?? true;
  const openapi =
    endpoint.expose?.openapi !== undefined
      ? endpoint.expose.openapi && options.openapiEnabled
      : options.openapiEnabled && http;

  let mcp = false;
  if (options.mcpEnabled) {
    if (endpoint.expose?.mcp !== undefined) {
      mcp = endpoint.expose.mcp;
    } else if (options.mcpPolicy === 'all') {
      mcp = true;
    } else if (options.mcpPolicy === 'read-only') {
      mcp = endpoint.method === 'get';
    } else {
      mcp = false;
    }
  }

  return { http, openapi, mcp };
}

/**
 * Performs fail-fast contract validation on an endpoint during `register()`.
 */
export function validateEndpointContract(
  endpoint: EndpointDefinition<
    EndpointInputContract | undefined,
    ZodType | undefined,
    Record<string, unknown>,
    unknown
  >,
  existingIds: ReadonlySet<string>,
  options: {
    readonly openapiEnabled: boolean;
    readonly mcpEnabled: boolean;
    readonly mcpPolicy: 'read-only' | 'opt-in' | 'all';
  },
): void {
  if (!ENDPOINT_ID_REGEX.test(endpoint.id)) {
    throw new StartupContractError(
      'ERR_INVALID_ENDPOINT_ID',
      `Endpoint id "${endpoint.id}" violates ^[a-zA-Z0-9_-]{1,64}$.`,
      'Use only alphanumeric characters, underscores, or hyphens (1-64 chars) for endpoint id.',
    );
  }

  if (existingIds.has(endpoint.id)) {
    throw new StartupContractError(
      'ERR_DUPLICATE_ENDPOINT_ID',
      `Duplicate endpoint id "${endpoint.id}" registered.`,
      'Ensure every endpoint registered on the app has a unique id.',
    );
  }

  // Validate route params vs input.params
  const pathParams = extractPathParams(endpoint.path);
  const schemaParamKeys = endpoint.input?.params ? Object.keys(endpoint.input.params.shape) : [];

  if (pathParams.length > 0 || schemaParamKeys.length > 0) {
    const pathSet = new Set(pathParams);
    const schemaSet = new Set(schemaParamKeys);
    const missingInSchema = pathParams.filter((p) => !schemaSet.has(p));
    const extraInSchema = schemaParamKeys.filter((k) => !pathSet.has(k));
    if (missingInSchema.length > 0 || extraInSchema.length > 0) {
      throw new StartupContractError(
        'ERR_ROUTE_PARAM_MISMATCH',
        `Endpoint "${endpoint.id}" path params [${pathParams.join(', ')}] do not match input.params keys [${schemaParamKeys.join(', ')}].`,
        'Align :param segments in path with the keys in input.params.',
      );
    }
  }

  // Validate lowercase headers
  if (endpoint.input?.headers) {
    for (const key of Object.keys(endpoint.input.headers.shape)) {
      if (key !== key.toLowerCase()) {
        throw new StartupContractError(
          'ERR_UPPERCASE_HEADER_KEY',
          `Endpoint "${endpoint.id}" input.headers key "${key}" contains uppercase letters.`,
          `Rename header key "${key}" to lowercase "${key.toLowerCase()}".`,
        );
      }
    }
  }

  // Validate status 204 output rule
  if (endpoint.status === 204 && endpoint.output !== undefined && !isZodVoid(endpoint.output)) {
    throw new StartupContractError(
      'ERR_INVALID_204_OUTPUT',
      `Endpoint "${endpoint.id}" declares status 204 with a non-void output schema.`,
      'Remove the output schema or use z.void() for 204 No Content endpoints.',
    );
  }

  const exposure = resolveEndpointExposure(endpoint, options);

  // Validate MCP key collisions across params, query, and body
  if (exposure.mcp && endpoint.input) {
    const seenKeys = new Map<string, string>();
    const checkKeys = (keys: string[], source: string): void => {
      for (const key of keys) {
        const prev = seenKeys.get(key);
        if (prev !== undefined) {
          throw new StartupContractError(
            'ERR_MCP_KEY_COLLISION',
            `Endpoint "${endpoint.id}" has overlapping MCP input key "${key}" in both ${prev} and ${source}.`,
            'Rename the conflicting property or disable MCP exposure via expose: { mcp: false }.',
          );
        }
        seenKeys.set(key, source);
      }
    };
    if (endpoint.input.params) checkKeys(Object.keys(endpoint.input.params.shape), 'params');
    if (endpoint.input.query) checkKeys(Object.keys(endpoint.input.query.shape), 'query');
    if (endpoint.input.body && 'shape' in endpoint.input.body) {
      const bodyObj = endpoint.input.body as ZodObject<ZodRawShape>;
      checkKeys(Object.keys(bodyObj.shape), 'body');
    }
  }

  // Validate JSON Schema serializability when OpenAPI or MCP is enabled
  if (exposure.openapi || exposure.mcp) {
    if (endpoint.input?.params) {
      assertSerializableSchema(endpoint.input.params, `${endpoint.id}.input.params`);
    }
    if (endpoint.input?.query) {
      assertSerializableSchema(endpoint.input.query, `${endpoint.id}.input.query`);
    }
    if (endpoint.input?.headers) {
      assertSerializableSchema(endpoint.input.headers, `${endpoint.id}.input.headers`);
    }
    if (endpoint.input?.body) {
      assertSerializableSchema(endpoint.input.body, `${endpoint.id}.input.body`);
    }
    if (endpoint.output) {
      assertSerializableSchema(endpoint.output, `${endpoint.id}.output`);
    }
  }
}
