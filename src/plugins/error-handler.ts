import type { FastifyError } from 'fastify';
import fp from 'fastify-plugin';
import {
  hasZodFastifySchemaValidationErrors,
  isResponseSerializationError,
} from 'fastify-type-provider-zod';

import {
  buildProblemDetail,
  codeForStatus,
  ERROR_CODES,
  ProblemDetailError,
  titleForCode,
} from '../lib/errors.js';

function validationField(instancePath: string): string {
  const path = instancePath.replace(/^\//, '').replaceAll('/', '.');
  return path === '' ? 'body' : path;
}

function validationDetail(
  validation: ReadonlyArray<{ instancePath: string; message?: string | undefined }>,
): string {
  const parts = validation.map(
    (issue) => `${validationField(issue.instancePath)}: ${issue.message ?? 'Invalid value'}`,
  );
  return parts.join('; ') || 'The request is invalid.';
}

/**
 * The single place that turns errors into RFC 9457 problem details.
 *
 * Fastify defaults request-schema failures to 400; the contract requires 422
 * `validation_error` for schema failures and 400 `invalid_request` for semantic
 * failures, so both paths are explicit here (ADR-0012).
 */
export const errorHandlerPlugin = fp(
  async (app) => {
    app.setErrorHandler((error: FastifyError, request, reply) => {
      if (hasZodFastifySchemaValidationErrors(error)) {
        return reply
          .code(422)
          .send(
            buildProblemDetail(
              app.config.problemsBaseUrl,
              422,
              ERROR_CODES.validationError,
              validationDetail(error.validation),
            ),
          );
      }

      // Fastify's default JSON parser reports malformed content as 400
      // `invalid_request`. The reference (Pydantic) and ADR-0012 treat a
      // malformed body as a request-schema failure: 422 `validation_error`.
      // Hand-parsed scopes (profile, role sets, Google sign-in, import) replace
      // this parser and keep their own 400/422 semantics, so this mapping only
      // applies to schema-validated routes.
      if (
        error.code === 'FST_ERR_CTP_INVALID_JSON_BODY' ||
        error.code === 'FST_ERR_CTP_EMPTY_JSON_BODY'
      ) {
        return reply
          .code(422)
          .send(
            buildProblemDetail(
              app.config.problemsBaseUrl,
              422,
              ERROR_CODES.validationError,
              'body: JSON decode error',
            ),
          );
      }

      if (isResponseSerializationError(error)) {
        request.log.error({ err: error }, 'response serialization failed');
        return reply
          .code(500)
          .send(
            buildProblemDetail(
              app.config.problemsBaseUrl,
              500,
              ERROR_CODES.internalError,
              'An internal error occurred.',
            ),
          );
      }

      if (error instanceof ProblemDetailError) {
        if (error.headers !== undefined) {
          reply.headers(error.headers);
        }
        return reply
          .code(error.statusCode)
          .send(
            buildProblemDetail(
              app.config.problemsBaseUrl,
              error.statusCode,
              error.code,
              error.message,
              error.title,
            ),
          );
      }

      const status =
        error.statusCode !== undefined && error.statusCode >= 400 && error.statusCode < 600
          ? error.statusCode
          : 500;

      if (status >= 500) {
        request.log.error({ err: error }, 'unhandled request error');
        return reply
          .code(500)
          .send(
            buildProblemDetail(
              app.config.problemsBaseUrl,
              500,
              ERROR_CODES.internalError,
              'An internal error occurred.',
            ),
          );
      }

      const code = codeForStatus(status);
      const detail = error.message.length > 0 ? error.message : titleForCode(code);
      return reply
        .code(status)
        .send(buildProblemDetail(app.config.problemsBaseUrl, status, code, detail));
    });

    app.setNotFoundHandler((request, reply) => {
      return reply
        .code(404)
        .send(
          buildProblemDetail(
            app.config.problemsBaseUrl,
            404,
            ERROR_CODES.notFound,
            `Route ${request.method} ${request.url} not found.`,
          ),
        );
    });
  },
  { name: 'error-handler' },
);
