import type { FastifyInstance } from 'fastify';

import { ERROR_CODES, ProblemDetailError, type ErrorCode } from './errors.js';

export const MALFORMED_BODY_DETAIL = 'The request body is malformed.';

/**
 * Sentinel returned by the hand-parsed body parsers for anything that is not
 * parseable JSON. Identity comparison is safe because only those parsers
 * produce it.
 */
export const MALFORMED_BODY = Object.freeze({ malformed: true });

/**
 * Replace the default JSON parser in an encapsulated scope with one that
 * defers malformed/empty bodies to the route instead of Fastify's 400.
 *
 * `onMalformed` decides what the parser yields for an empty or unparseable
 * body. Returning an `Error` makes Fastify fail the request with it (used by
 * the import route to answer 422); any other value becomes the parsed body
 * (the hand-parsed routes use the `MALFORMED_BODY` sentinel).
 */
export function addHandParsedJsonBodyParser(
  scope: FastifyInstance,
  onMalformed: () => unknown | Error = () => MALFORMED_BODY,
): void {
  scope.removeContentTypeParser('application/json');
  scope.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => {
    const raw = typeof body === 'string' ? body : body.toString('utf8');
    const reject = (): void => {
      const result = onMalformed();
      if (result instanceof Error) {
        done(result);
      } else {
        done(null, result);
      }
    };

    if (raw.length === 0) {
      reject();
      return;
    }
    try {
      done(null, JSON.parse(raw) as unknown);
    } catch {
      reject();
    }
  });
}

/**
 * Require a hand-parsed request body to be a JSON object.
 *
 * The malformed sentinel and any non-object JSON value both map to the same
 * problem detail, so callers pass the code (and optionally detail) their
 * contract expects.
 */
export function jsonObjectBody(
  body: unknown,
  options: { code?: ErrorCode; detail?: string } = {},
): Record<string, unknown> {
  if (body === MALFORMED_BODY || typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ProblemDetailError(
      400,
      options.code ?? ERROR_CODES.validationError,
      options.detail ?? MALFORMED_BODY_DETAIL,
    );
  }
  return body as Record<string, unknown>;
}
