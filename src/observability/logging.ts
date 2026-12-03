/**
 * Logging hardening shared by the app factory and tests.
 *
 * Two layers cooperate:
 *  - pino `redact` paths censor secrets in structured fields (headers, bodies,
 *    tokens) wherever they are logged.
 *  - a custom `req` serializer rewrites the request URL, because pino redaction
 *    matches object paths and cannot censor a substring of the URL string that
 *    Fastify's default request log emits (`GET /events?...&access_token=...`).
 */

export const LOG_CENSOR = '[REDACTED]';

/**
 * Query parameters that must never appear in logs. `access_token` is the
 * contract's SSE credential (EventSource cannot send headers); the others are
 * defensive coverage for reset/refresh material reaching a URL.
 */
const SECRET_QUERY_PARAMETERS = [
  'access_token',
  'accessToken',
  'reset_token',
  'refresh_token',
  'token',
] as const;

/** Replace the value of every secret-bearing query parameter in `url`. */
export function redactUrl(url: string): string {
  let redacted = url;
  for (const parameter of SECRET_QUERY_PARAMETERS) {
    const pattern = new RegExp(`([?&]${parameter}=)[^&#]*`, 'gi');
    redacted = redacted.replace(pattern, `$1${LOG_CENSOR}`);
  }
  return redacted;
}

/**
 * Pino redaction paths.
 *
 * Wildcard entries cover one nesting level (for example `body.password`);
 * explicit top-level and Fastify request entries cover the common shapes. The
 * development `ConsoleMailer` deliberately logs its reset link, so that field
 * is not redacted here; raw tokens are.
 */
export const REDACT_PATHS = [
  'authorization',
  'cookie',
  'headers.authorization',
  'headers.cookie',
  '*.authorization',
  '*.cookie',
  'req.headers.authorization',
  'req.headers.cookie',
  'req.query.access_token',
  'access_token',
  '*.access_token',
  'password',
  '*.password',
  'currentPassword',
  '*.currentPassword',
  'newPassword',
  '*.newPassword',
  'refreshToken',
  '*.refreshToken',
  'resetToken',
  '*.resetToken',
  'token',
  '*.token',
  'idToken',
  '*.idToken',
] as const;

/** The raw request fields the serializer needs (Node's IncomingMessage shape). */
export interface SerializableRequest {
  method?: string;
  url?: string;
  hostname?: string;
  ip?: string;
  headers?: { host?: string | undefined };
  socket?: { remoteAddress?: string; remotePort?: number };
}

/**
 * A `req` serializer equivalent to pino's default, with the URL sanitized.
 *
 * Fastify installs pino's default request serializer; overriding it preserves
 * the same fields while ensuring `access_token` never reaches the log.
 */
export function serializeRequest(request: SerializableRequest): Record<string, unknown> {
  return {
    method: request.method,
    url: redactUrl(request.url ?? ''),
    hostname: request.hostname ?? request.headers?.host,
    remoteAddress: request.ip ?? request.socket?.remoteAddress,
    remotePort: request.socket?.remotePort,
  };
}
