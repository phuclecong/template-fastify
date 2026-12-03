import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import SwaggerParser from '@apidevtools/swagger-parser';
import type { OpenAPIV3 } from 'openapi-types';

import type { components, operations } from '../../src/contract/openapi.js';

export type ContractOperationId = keyof operations;
export type ContractError = components['schemas']['Error'];

export const CONTRACT_PATH = fileURLToPath(new URL('../../docs/openapi.yaml', import.meta.url));

export interface ContractOperation {
  operationId: string;
  method: string;
  path: string;
  operation: OpenAPIV3.OperationObject;
}

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head', 'trace']);

let contractPromise: Promise<OpenAPIV3.Document> | undefined;

/** Parse and fully dereference the frozen contract. Cached for the process. */
export function loadContract(): Promise<OpenAPIV3.Document> {
  contractPromise ??= SwaggerParser.dereference(CONTRACT_PATH) as Promise<OpenAPIV3.Document>;
  return contractPromise;
}

/** The path prefix declared by the contract's first server entry. */
function contractPrefix(contract: OpenAPIV3.Document): string {
  const serverUrl = contract.servers?.[0]?.url;
  if (serverUrl === undefined) {
    return '';
  }
  const pathname = serverUrl.startsWith('http') ? new URL(serverUrl).pathname : serverUrl;
  return pathname.length > 1 ? pathname.replace(/\/+$/, '') : '';
}

/** The path prefix declared by the contract's server entry (e.g. `/api/v1`). */
export async function contractPathPrefix(): Promise<string> {
  return contractPrefix(await loadContract());
}

/** Every operation declared in the contract, with its fully prefixed path. */
export async function contractOperations(): Promise<ContractOperation[]> {
  const contract = await loadContract();
  const prefix = contractPrefix(contract);
  const result: ContractOperation[] = [];

  for (const [path, item] of Object.entries(contract.paths)) {
    if (item === undefined) {
      continue;
    }
    for (const [method, operation] of Object.entries(item)) {
      if (!HTTP_METHODS.has(method)) {
        continue;
      }
      const typed = operation as OpenAPIV3.OperationObject;
      if (typed.operationId === undefined) {
        throw new Error(
          `Contract operation ${method.toUpperCase()} ${prefix}${path} has no operationId`,
        );
      }
      result.push({
        operationId: typed.operationId,
        method,
        path: `${prefix}${path}`,
        operation: typed,
      });
    }
  }

  return result;
}

/** Find one operation by its stable operationId. */
export async function contractOperation(operationId: string): Promise<ContractOperation> {
  const found = (await contractOperations()).find(
    (operation) => operation.operationId === operationId,
  );
  if (found === undefined) {
    throw new Error(`Unknown contract operationId: ${operationId}`);
  }
  return found;
}

export interface ResponseValidationResult {
  message: string;
  errors?: unknown;
}

interface ResponseValidator {
  validateResponse(status: unknown, response: unknown): ResponseValidationResult | undefined;
}

type ResponseValidatorConstructor = new (args: {
  responses: Record<string, { schema: unknown }>;
}) => ResponseValidator;

const require = createRequire(import.meta.url);
// openapi-response-validator ships CommonJS with `exports.default`; createRequire
// avoids ESM/CJS default-interop ambiguity.
const OpenAPIResponseValidator = (
  require('openapi-response-validator') as { default: ResponseValidatorConstructor }
).default;

/**
 * Build an `openapi-response-validator` from a (dereferenced) operation.
 *
 * The validator predates OpenAPI 3 response `content`; this adapter lifts each
 * `application/json` schema into the shape it expects. Responses without a
 * JSON body (e.g. 204) are omitted from validation.
 */
function responseValidatorFor(operation: OpenAPIV3.OperationObject): ResponseValidator {
  const responses: Record<string, { schema: OpenAPIV3.SchemaObject }> = {};

  for (const [status, response] of Object.entries(operation.responses ?? {})) {
    if (response === undefined || response === null || '$ref' in response) {
      continue;
    }
    const schema = response.content?.['application/json']?.schema;
    if (schema !== undefined && !('$ref' in schema)) {
      responses[status] = { schema };
    }
  }

  if (Object.keys(responses).length === 0) {
    throw new Error('Contract operation has no JSON response schema to validate');
  }

  return new OpenAPIResponseValidator({ responses });
}

/**
 * Validate an actual response body against a contract operation's response
 * schema. Returns `undefined` when valid.
 */
export async function validateContractResponse(
  operationId: ContractOperationId | string,
  status: number,
  body: unknown,
): Promise<ResponseValidationResult | undefined> {
  const { operation } = await contractOperation(operationId);
  const validator = responseValidatorFor(operation);
  return validator.validateResponse(String(status), body);
}

/** Assert that a response body conforms to the contract; throws with details. */
export async function assertContractResponse(
  operationId: ContractOperationId | string,
  status: number,
  body: unknown,
): Promise<void> {
  const result = await validateContractResponse(operationId, status, body);
  if (result !== undefined) {
    throw new Error(
      `Response for ${operationId} ${status} does not match the contract: ${JSON.stringify(result, null, 2)}`,
    );
  }
}

/** The minimum shape of a Fastify inject or fetch response. */
export interface ContractResponseLike {
  statusCode: number;
  body: string;
  headers: Record<string, string | string[] | number | undefined>;
}

export interface DeclaredSuccessResponse {
  status: number;
  mediaType: string | undefined;
  schema: OpenAPIV3.SchemaObject | undefined;
}

/**
 * The single 2xx response an operation declares.
 *
 * Every contract operation has exactly one success status; failing loudly here
 * keeps the conformance suite honest if the contract ever gains an overload.
 */
export async function declaredSuccessResponse(
  operationId: ContractOperationId | string,
): Promise<DeclaredSuccessResponse> {
  const { operation } = await contractOperation(operationId);
  const success = Object.entries(operation.responses ?? {}).filter(([status]) =>
    /^2\d\d$/.test(status),
  );
  if (success.length !== 1) {
    throw new Error(
      `Contract operation ${operationId} declares ${success.length} success responses; expected exactly one`,
    );
  }

  const [status, response] = success[0] ?? [];
  if (status === undefined || response === undefined || '$ref' in response) {
    throw new Error(`Contract operation ${operationId} has an invalid success response`);
  }

  const mediaTypes = Object.keys(response.content ?? {});
  if (mediaTypes.length > 1) {
    throw new Error(
      `Contract operation ${operationId} declares multiple success media types: ${mediaTypes.join(', ')}`,
    );
  }

  const mediaType = mediaTypes[0];
  const schema = mediaType === undefined ? undefined : response.content?.[mediaType]?.schema;
  return {
    status: Number(status),
    mediaType,
    schema: schema !== undefined && !('$ref' in schema) ? schema : undefined,
  };
}

function headerValue(
  headers: Record<string, string | string[] | number | undefined>,
  name: string,
): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) {
      if (Array.isArray(value)) {
        return value.join(', ');
      }
      return value === undefined ? undefined : String(value);
    }
  }
  return undefined;
}

/**
 * Assert an actual HTTP response conforms to an operation's declared success
 * response.
 *
 * JSON bodies are validated against the frozen contract schema. The two
 * non-JSON success media types are asserted by media type (CSV bytes and SSE
 * frames have their own integration assertions). Body-less successes (202/204)
 * must return an empty body.
 */
export async function assertContractSuccess(
  operationId: ContractOperationId | string,
  response: ContractResponseLike,
): Promise<void> {
  const declared = await declaredSuccessResponse(operationId);

  if (response.statusCode !== declared.status) {
    throw new Error(
      `${operationId} returned ${response.statusCode}; contract declares ${declared.status}`,
    );
  }

  const contentType = headerValue(response.headers, 'content-type') ?? '';

  if (declared.mediaType === 'application/json') {
    let body: unknown;
    try {
      body = JSON.parse(response.body);
    } catch {
      throw new Error(`${operationId} returned a non-JSON success body: ${response.body}`);
    }
    const result = await validateContractResponse(operationId, declared.status, body);
    if (result !== undefined) {
      throw new Error(
        `Response for ${operationId} ${declared.status} does not match the contract: ${JSON.stringify(result, null, 2)}`,
      );
    }
    return;
  }

  if (declared.mediaType === 'text/csv') {
    if (!contentType.toLowerCase().startsWith('text/csv')) {
      throw new Error(`${operationId} returned Content-Type ${contentType}; expected text/csv`);
    }
    if (typeof response.body !== 'string' || response.body.length === 0) {
      throw new Error(`${operationId} returned an empty CSV body`);
    }
    return;
  }

  if (declared.mediaType === 'text/event-stream') {
    if (!contentType.toLowerCase().includes('text/event-stream')) {
      throw new Error(
        `${operationId} returned Content-Type ${contentType}; expected text/event-stream`,
      );
    }
    return;
  }

  if (declared.mediaType === undefined) {
    if (response.body !== '') {
      throw new Error(
        `${operationId} declares a ${declared.status} response with no body, but returned: ${response.body}`,
      );
    }
    return;
  }

  throw new Error(
    `${operationId} declares an unsupported success media type: ${declared.mediaType}`,
  );
}
