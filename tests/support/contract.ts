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
