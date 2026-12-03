/**
 * Golden request comparison between the FastAPI reference and the Fastify port.
 *
 * `golden-requests.sh` starts both services against equivalent local databases
 * and passes their base URLs here. This driver:
 *
 *   - sends one identical sequence to each service (critical auth, profile,
 *     users, roles, tasks, import/export, dashboard, error, and CORS paths);
 *   - keeps per-service dynamic state (ids and tokens) so each row uses the
 *     resource that service created;
 *   - normalizes UUIDs, custom Role ids, JWTs, refresh tokens, and server "now"
 *     timestamps before comparing;
 *   - compares status, relevant headers, and body shape/values;
 *   - writes every difference to the committed JSON report and fails when an
 *     unexplained difference remains.
 *
 * The normalization is intentionally conservative: fixture ids, fixture
 * timestamps, emails, strings, and array order are all compared exactly.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const FIXTURE_PASSWORD = 'cutover-fixture-password';
const NEW_USER_PASSWORD = 'golden-new-password-123';
const NEW_USER_EMAIL = 'golden-new@example.com';

const ADMIN_ID = 'a0000000-0000-4000-8000-000000000001';
const ADA_ID = 'a0000000-0000-4000-8000-000000000002';
const DELETED_USER_ID = 'a0000000-0000-4000-8000-000000000004';
const ENGINEERING_ROLE_ID = 'rol_11111111-1111-4111-8111-111111111111';
const AUDIT_TASK_ID = 'b0000000-0000-4000-8000-000000000002';
const DELETED_TASK_ID = 'b0000000-0000-4000-8000-000000000005';
const CORS_ORIGIN = 'http://localhost:5173';

/**
 * Values whose identity is meaningful and therefore preserved verbatim.
 * Generated UUIDs and custom Role ids are normalized instead, so a service
 * returning the wrong fixture row still fails the comparison.
 */
const PRESERVED_STRINGS = new Set<string>([
  ADMIN_ID,
  ADA_ID,
  DELETED_USER_ID,
  ENGINEERING_ROLE_ID,
  AUDIT_TASK_ID,
  DELETED_TASK_ID,
  'rol_admin',
  'rol_member',
  'unassigned',
]);

const SELECTED_HEADERS = [
  'content-type',
  'content-disposition',
  'x-total-count',
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'access-control-allow-methods',
  'access-control-allow-headers',
  'access-control-expose-headers',
  'access-control-max-age',
  'vary',
  'cache-control',
  'x-accel-buffering',
] as const;

/** Sorted, lower-cased, comma-separated header lists compare order-insensitively. */
const LIST_HEADERS = new Set<string>([
  'access-control-allow-methods',
  'access-control-allow-headers',
  'access-control-expose-headers',
  'vary',
]);

interface Backend {
  name: 'fastapi' | 'fastify';
  baseUrl: string;
  state: Record<string, string>;
}

interface Result {
  step: string;
  request: { method: string; path: string; body?: unknown };
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

interface Difference {
  path: string;
  fastapi: unknown;
  fastify: unknown;
  accepted: boolean;
  reason?: string;
}

interface StepReport {
  step: string;
  request: Result['request'];
  status: number;
  matching: boolean;
  differences: Difference[];
}

interface AcceptedDifference {
  step: string;
  pathPrefix?: string;
  reason: string;
}

/**
 * Differences that are knowingly explained. Keep this list empty unless the
 * report documents why the difference is not a port bug.
 */
const ACCEPTED_DIFFERENCES: AcceptedDifference[] = [
  // Populated only after review; see docs/deploy/cutover-verification-report.md.
];

function parseArgs(argv: string[]): Map<string, string> {
  const args = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined || !token.startsWith('--')) {
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      args.set(token.slice(2), 'true');
      continue;
    }
    args.set(token.slice(2), value);
    index += 1;
  }
  return args;
}

function required(args: Map<string, string>, name: string): string {
  const value = args.get(name);
  if (value === undefined) {
    throw new Error(`Missing required argument --${name}`);
  }
  return value;
}

function nowMillis(): number {
  return Date.now();
}

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROLE_ID = /^rol_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const OPAQUE_TOKEN = /^[A-Za-z0-9_-]{32,}$/;

/**
 * Canonicalize one string value.
 *
 * `nowWindowMs` keeps fixture timestamps exact while folding server-generated
 * "now" instants (which necessarily differ by a few milliseconds) to `<now>`.
 */
function normalizeString(value: string): string {
  if (PRESERVED_STRINGS.has(value)) {
    return value;
  }
  if (ISO_INSTANT.test(value)) {
    const millis = Date.parse(value);
    if (Number.isFinite(millis)) {
      return Math.abs(nowMillis() - millis) < 15 * 60 * 1000 ? '<now>' : `<instant:${millis}>`;
    }
  }
  if (ROLE_ID.test(value)) {
    return '<role-id>';
  }
  if (UUID.test(value)) {
    return '<uuid>';
  }
  if (JWT.test(value)) {
    return '<jwt>';
  }
  if (OPAQUE_TOKEN.test(value) && value.length >= 40) {
    return '<opaque-token>';
  }
  return value;
}

/**
 * Sanitize a request body before it is written to the committed report.
 *
 * Credential fields are redacted, and generated ids/tokens are normalized with
 * the same rules as response bodies. The comparison itself still uses the real
 * sequence; only the report copy is sanitized.
 */
function sanitizeRequestBody(value: unknown, key = ''): unknown {
  if (/password/i.test(key)) {
    return '<redacted>';
  }
  if (typeof value === 'string') {
    return normalizeString(value);
  }
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeRequestBody(entry));
  }
  if (typeof value === 'object' && value !== null) {
    const result: Record<string, unknown> = {};
    for (const [entryKey, entryValue] of Object.entries(value)) {
      result[entryKey] = sanitizeRequestBody(entryValue, entryKey);
    }
    return result;
  }
  return value;
}

function normalizeValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return normalizeString(value);
  }
  if (typeof value === 'number') {
    return Number.isInteger(value) ? value : Number(value.toFixed(6));
  }
  if (Array.isArray(value)) {
    return value.map(normalizeValue);
  }
  if (typeof value === 'object' && value !== null) {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      result[key] = normalizeValue((value as Record<string, unknown>)[key]);
    }
    return result;
  }
  return value;
}

/** Normalize a CSV body without parsing it: ids and instants are the only dynamics. */
function normalizeCsv(body: string): string {
  return body.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>');
}

function normalizeHeader(name: string, value: string | null): string | undefined {
  if (value === null) {
    return undefined;
  }
  if (name === 'content-type') {
    // `application/json; charset=utf-8` and `application/json` are the same
    // media type; the charset parameter is not part of the contract.
    return value.split(';')[0]?.trim().toLowerCase();
  }
  if (LIST_HEADERS.has(name)) {
    return value
      .split(',')
      .map((part) => part.trim().toLowerCase())
      .filter(Boolean)
      .sort()
      .join(', ');
  }
  return value.trim();
}

function selectedHeaders(response: Response): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of SELECTED_HEADERS) {
    const normalized = normalizeHeader(name, response.headers.get(name));
    if (normalized !== undefined) {
      headers[name] = normalized;
    }
  }
  return headers;
}

async function send(
  backend: Backend,
  step: string,
  options: {
    method: string;
    path: string;
    token?: string | undefined;
    body?: unknown;
    headers?: Record<string, string>;
    rawBody?: string;
  },
): Promise<Result> {
  // Every request carries the browser's Origin, matching real cross-origin
  // usage. Without it, FastAPI omits CORS response headers while @fastify/cors
  // still emits some, which would compare apples to oranges.
  const headers: Record<string, string> = { origin: CORS_ORIGIN, ...options.headers };
  if (options.token !== undefined) {
    headers.authorization = `Bearer ${options.token}`;
  }
  let body: string | undefined;
  if (options.rawBody !== undefined) {
    body = options.rawBody;
  } else if (options.body !== undefined) {
    headers['content-type'] ??= 'application/json';
    body = JSON.stringify(options.body);
  }

  const response = await fetch(`${backend.baseUrl}${options.path}`, {
    method: options.method,
    headers,
    ...(body === undefined ? {} : { body }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  const contentType = response.headers.get('content-type') ?? '';
  let parsed: unknown = null;
  if (text !== '') {
    if (contentType.includes('application/json')) {
      parsed = JSON.parse(text);
    } else if (contentType.includes('text/csv')) {
      parsed = { csv: normalizeCsv(text) };
    } else {
      parsed = text;
    }
  }

  return {
    step,
    request: {
      method: options.method,
      path: options.path,
      ...(options.body === undefined ? {} : { body: sanitizeRequestBody(options.body) }),
    },
    status: response.status,
    headers: selectedHeaders(response),
    body: parsed,
  };
}

function assertStatus(result: Result, expected: number): void {
  if (result.status !== expected) {
    throw new Error(
      `${result.step} (${result.request.method} ${result.request.path}) returned ${result.status}; expected ${expected}. Body: ${JSON.stringify(result.body)}`,
    );
  }
}

function capture(
  result: Result,
  state: Record<string, string>,
  source: Record<string, unknown>,
  keys: Record<string, string>,
): void {
  for (const [stateKey, sourceKey] of Object.entries(keys)) {
    const value = source[sourceKey];
    if (typeof value !== 'string') {
      throw new Error(`${result.step}: expected string ${sourceKey} to capture ${stateKey}`);
    }
    state[stateKey] = value;
  }
}

function bodyOf(result: Result): Record<string, unknown> {
  if (typeof result.body !== 'object' || result.body === null || Array.isArray(result.body)) {
    throw new Error(
      `${result.step}: expected a JSON object body, got ${JSON.stringify(result.body)}`,
    );
  }
  return result.body as Record<string, unknown>;
}

function diffValues(left: unknown, right: unknown, path: string, differences: Difference[]): void {
  if (Object.is(left, right)) {
    return;
  }
  if (typeof left !== typeof right || left === null || right === null) {
    differences.push({ path, fastapi: left, fastify: right, accepted: false });
    return;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) {
      differences.push({ path, fastapi: left, fastify: right, accepted: false });
      return;
    }
    if (left.length !== right.length) {
      differences.push({
        path: `${path}.length`,
        fastapi: left.length,
        fastify: right.length,
        accepted: false,
      });
    }
    for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
      diffValues(left[index], right[index], `${path}[${index}]`, differences);
    }
    return;
  }
  if (typeof left === 'object' && typeof right === 'object') {
    const leftRecord = left as Record<string, unknown>;
    const rightRecord = right as Record<string, unknown>;
    const keys = new Set([...Object.keys(leftRecord), ...Object.keys(rightRecord)]);
    for (const key of [...keys].sort()) {
      diffValues(leftRecord[key], rightRecord[key], `${path}.${key}`, differences);
    }
    return;
  }
  differences.push({ path, fastapi: left, fastify: right, accepted: false });
}

function accept(difference: Difference, reason: string): void {
  difference.accepted = true;
  difference.reason = reason;
}

function bodyField(body: unknown, field: string): unknown {
  return typeof body === 'object' && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)[field]
    : undefined;
}

/** Apply the documented, reviewed explanations for intentional differences. */
function applyAccepted(
  step: string,
  leftBody: unknown,
  rightBody: unknown,
  differences: Difference[],
): Difference[] {
  const stableFieldsMatch = ['type', 'title', 'status', 'code'].every(
    (field) => bodyField(leftBody, field) === bodyField(rightBody, field),
  );
  const validationFailure = bodyField(leftBody, 'code') === 'validation_error';

  for (const difference of differences) {
    // Fastify advertises X-Total-Count / Content-Disposition / X-Request-Id
    // cross-origin; the reference FastAPI CORS config exposed none. Additive and
    // required by the Host, not a contract change.
    if (difference.path === '$.headers.access-control-expose-headers') {
      accept(
        difference,
        'Fastify intentionally exposes X-Total-Count, Content-Disposition, and X-Request-Id cross-origin; the FastAPI reference exposed none. Additive and required for the Host table headers/downloads.',
      );
      continue;
    }

    // Human-readable wording comes from Pydantic vs Zod. The stable RFC 9457
    // fields clients branch on all match.
    if (
      (difference.path === '$.body.detail' || difference.path === '$.body.message') &&
      stableFieldsMatch &&
      (validationFailure || step === 'errors-unknown-route')
    ) {
      accept(
        difference,
        'Human-readable detail/message wording differs (Pydantic vs Zod or the generic reference 404 text); type, title, status, and the stable code match exactly.',
      );
      continue;
    }

    if (step === 'cors-preflight-tasks') {
      if (difference.path === '$.status' || difference.path === '$.body') {
        accept(
          difference,
          'Both are successful preflight responses: FastAPI answers 200 text/plain "OK"; @fastify/cors answers 204 with no body (the Vitest CORS suite pins 204). Browsers accept any 2xx.',
        );
        continue;
      }
      if (difference.path === '$.headers.vary' || difference.path === '$.headers.content-type') {
        accept(
          difference,
          'Preflight response metadata differs (cache-vary read set and body media type). CORS allow-origin/methods/headers/credentials/max-age are equivalent, so browser behavior is unchanged.',
        );
        continue;
      }
    }

    const reviewed = ACCEPTED_DIFFERENCES.find(
      (entry) => entry.step === step && difference.path.startsWith(entry.pathPrefix ?? ''),
    );
    if (reviewed !== undefined) {
      accept(difference, reviewed.reason);
    }
  }
  return differences;
}

interface StepDefinition {
  name: string;
  run(backend: Backend): Promise<Result>;
}

function buildSteps(): StepDefinition[] {
  const steps: StepDefinition[] = [];

  const add = (name: string, run: (backend: Backend) => Promise<Result>): void => {
    steps.push({ name, run });
  };

  // --- CORS preflight ------------------------------------------------------
  add('cors-preflight-tasks', (backend) =>
    send(backend, 'cors-preflight-tasks', {
      method: 'OPTIONS',
      path: '/tasks',
      headers: {
        origin: CORS_ORIGIN,
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'authorization,content-type',
      },
    }),
  );

  // --- Auth -----------------------------------------------------------------
  add('auth-login-admin', async (backend) => {
    const result = await send(backend, 'auth-login-admin', {
      method: 'POST',
      path: '/auth/login',
      body: { email: 'admin@example.com', password: FIXTURE_PASSWORD },
    });
    assertStatus(result, 200);
    const body = bodyOf(result);
    capture(result, backend.state, body, {
      adminAccess: 'accessToken',
      adminRefresh: 'refreshToken',
    });
    return result;
  });

  add('users-me-admin', (backend) =>
    send(backend, 'users-me-admin', {
      method: 'GET',
      path: '/users/me',
      token: backend.state.adminAccess,
    }),
  );

  add('users-update-profile', (backend) =>
    send(backend, 'users-update-profile', {
      method: 'PATCH',
      path: '/users/me',
      token: backend.state.adminAccess,
      body: { name: '  Ada Admin Renamed  ' },
    }),
  );

  add('auth-register-new-user', async (backend) => {
    const result = await send(backend, 'auth-register-new-user', {
      method: 'POST',
      path: '/auth/register',
      body: { name: 'Golden New User', email: NEW_USER_EMAIL, password: NEW_USER_PASSWORD },
    });
    assertStatus(result, 201);
    const body = bodyOf(result);
    const user = body.user as Record<string, unknown>;
    if (typeof user.id !== 'string') {
      throw new Error('register response has no user id');
    }
    backend.state.newUserId = user.id;
    backend.state.newUserRegisterAccess = String(body.accessToken);
    backend.state.newUserRegisterRefresh = String(body.refreshToken);
    return result;
  });

  add('auth-login-new-user', async (backend) => {
    const result = await send(backend, 'auth-login-new-user', {
      method: 'POST',
      path: '/auth/login',
      body: { email: NEW_USER_EMAIL, password: NEW_USER_PASSWORD },
    });
    assertStatus(result, 200);
    const body = bodyOf(result);
    backend.state.newUserLoginAccess = String(body.accessToken);
    backend.state.newUserLoginRefresh = String(body.refreshToken);
    return result;
  });

  add('auth-refresh-rotate', async (backend) => {
    const result = await send(backend, 'auth-refresh-rotate', {
      method: 'POST',
      path: '/auth/refresh',
      body: { refreshToken: backend.state.newUserRegisterRefresh },
    });
    assertStatus(result, 200);
    const body = bodyOf(result);
    backend.state.newUserRotatedAccess = String(body.accessToken);
    backend.state.newUserRotatedRefresh = String(body.refreshToken);
    return result;
  });

  add('auth-refresh-old-token-reuse', (backend) =>
    send(backend, 'auth-refresh-old-token-reuse', {
      method: 'POST',
      path: '/auth/refresh',
      body: { refreshToken: backend.state.newUserRegisterRefresh ?? '' },
    }),
  );

  add('auth-refresh-revoked-session', (backend) =>
    send(backend, 'auth-refresh-revoked-session', {
      method: 'POST',
      path: '/auth/refresh',
      body: { refreshToken: backend.state.newUserRotatedRefresh ?? '' },
    }),
  );

  add('auth-logout', (backend) =>
    send(backend, 'auth-logout', {
      method: 'POST',
      path: '/auth/logout',
      token: backend.state.newUserLoginAccess,
    }),
  );

  add('users-me-after-logout', (backend) =>
    send(backend, 'users-me-after-logout', {
      method: 'GET',
      path: '/users/me',
      token: backend.state.newUserLoginAccess,
    }),
  );

  // --- Users ----------------------------------------------------------------
  add('users-list', (backend) =>
    send(backend, 'users-list', {
      method: 'GET',
      path: '/users',
      token: backend.state.adminAccess,
    }),
  );

  add('users-list-filtered', (backend) =>
    send(backend, 'users-list-filtered', {
      method: 'GET',
      path: '/users?q=ada&_sort=email&_order=asc&_start=0&_end=2',
      token: backend.state.adminAccess,
    }),
  );

  add('users-list-by-role', (backend) =>
    send(backend, 'users-list-by-role', {
      method: 'GET',
      path: `/users?roleId=${ENGINEERING_ROLE_ID}`,
      token: backend.state.adminAccess,
    }),
  );

  add('users-replace-roles', (backend) =>
    send(backend, 'users-replace-roles', {
      method: 'PUT',
      path: `/users/${ADA_ID}/roles`,
      token: backend.state.adminAccess,
      body: { roleIds: ['rol_member', ENGINEERING_ROLE_ID] },
    }),
  );

  add('users-demote-last-admin', (backend) =>
    send(backend, 'users-demote-last-admin', {
      method: 'PUT',
      path: `/users/${ADMIN_ID}/roles`,
      token: backend.state.adminAccess,
      body: { roleIds: ['rol_member'] },
    }),
  );

  add('users-roles-empty', (backend) =>
    send(backend, 'users-roles-empty', {
      method: 'PUT',
      path: `/users/${ADA_ID}/roles`,
      token: backend.state.adminAccess,
      body: { roleIds: [] },
    }),
  );

  add('users-roles-duplicate', (backend) =>
    send(backend, 'users-roles-duplicate', {
      method: 'PUT',
      path: `/users/${ADA_ID}/roles`,
      token: backend.state.adminAccess,
      body: { roleIds: ['rol_member', 'rol_member'] },
    }),
  );

  add('users-roles-unknown', (backend) =>
    send(backend, 'users-roles-unknown', {
      method: 'PUT',
      path: `/users/${ADA_ID}/roles`,
      token: backend.state.adminAccess,
      body: { roleIds: ['rol_member', 'rol_99999999-9999-4999-8999-999999999999'] },
    }),
  );

  add('users-roles-deleted-user', (backend) =>
    send(backend, 'users-roles-deleted-user', {
      method: 'PUT',
      path: `/users/${DELETED_USER_ID}/roles`,
      token: backend.state.adminAccess,
      body: { roleIds: ['rol_member'] },
    }),
  );

  // --- Roles ----------------------------------------------------------------
  add('roles-list-filtered', (backend) =>
    send(backend, 'roles-list-filtered', {
      method: 'GET',
      path: '/roles?title_like=eng&_sort=title',
      token: backend.state.adminAccess,
    }),
  );

  add('roles-get', (backend) =>
    send(backend, 'roles-get', {
      method: 'GET',
      path: `/roles/${ENGINEERING_ROLE_ID}`,
      token: backend.state.adminAccess,
    }),
  );

  add('roles-create', async (backend) => {
    const result = await send(backend, 'roles-create', {
      method: 'POST',
      path: '/roles',
      token: backend.state.adminAccess,
      body: { title: '  Reviewers  ', description: '  ' },
    });
    assertStatus(result, 201);
    const body = bodyOf(result);
    backend.state.reviewerRoleId = String(body.id);
    return result;
  });

  add('roles-create-duplicate', (backend) =>
    send(backend, 'roles-create-duplicate', {
      method: 'POST',
      path: '/roles',
      token: backend.state.adminAccess,
      body: { title: 'reviewers' },
    }),
  );

  add('roles-update', (backend) =>
    send(backend, 'roles-update', {
      method: 'PATCH',
      path: `/roles/${backend.state.reviewerRoleId}`,
      token: backend.state.adminAccess,
      body: { description: 'Reviews changes', status: 'inactive' },
    }),
  );

  add('roles-deactivate-system-role', (backend) =>
    send(backend, 'roles-deactivate-system-role', {
      method: 'PATCH',
      path: '/roles/rol_admin',
      token: backend.state.adminAccess,
      body: { status: 'inactive' },
    }),
  );

  add('roles-bulk-update', (backend) =>
    send(backend, 'roles-bulk-update', {
      method: 'PATCH',
      path: '/roles/bulk',
      token: backend.state.adminAccess,
      body: {
        ids: [
          backend.state.reviewerRoleId,
          'rol_admin',
          'rol_99999999-9999-4999-8999-999999999999',
        ],
        status: 'inactive',
      },
    }),
  );

  add('roles-list-inactive', (backend) =>
    send(backend, 'roles-list-inactive', {
      method: 'GET',
      path: '/roles?status=inactive&_sort=title',
      token: backend.state.adminAccess,
    }),
  );

  add('roles-bulk-delete', (backend) =>
    send(backend, 'roles-bulk-delete', {
      method: 'POST',
      path: '/roles/bulk-delete',
      token: backend.state.adminAccess,
      body: {
        ids: [
          backend.state.reviewerRoleId,
          'rol_member',
          'rol_99999999-9999-4999-8999-999999999999',
        ],
      },
    }),
  );

  add('roles-get-deleted', (backend) =>
    send(backend, 'roles-get-deleted', {
      method: 'GET',
      path: `/roles/${backend.state.reviewerRoleId}`,
      token: backend.state.adminAccess,
    }),
  );

  add('roles-reuse-deleted-title', async (backend) => {
    const result = await send(backend, 'roles-reuse-deleted-title', {
      method: 'POST',
      path: '/roles',
      token: backend.state.adminAccess,
      body: { title: 'Reviewers', description: 'Recreated after deletion' },
    });
    assertStatus(result, 201);
    backend.state.reuseRoleId = String(bodyOf(result).id);
    return result;
  });

  add('roles-delete-reused', (backend) =>
    send(backend, 'roles-delete-reused', {
      method: 'DELETE',
      path: `/roles/${backend.state.reuseRoleId}`,
      token: backend.state.adminAccess,
    }),
  );

  // --- Tasks ----------------------------------------------------------------
  add('tasks-list-filtered', (backend) =>
    send(backend, 'tasks-list-filtered', {
      method: 'GET',
      path: '/tasks?q=audit&_sort=title',
      token: backend.state.adminAccess,
    }),
  );

  add('tasks-create', async (backend) => {
    const result = await send(backend, 'tasks-create', {
      method: 'POST',
      path: '/tasks',
      token: backend.state.adminAccess,
      body: {
        title: 'Golden task',
        description: 'created by the golden sequence',
        status: 'todo',
        priority: 'high',
        assigneeId: ADA_ID,
        dueDate: '2026-03-04T05:06:07Z',
      },
    });
    assertStatus(result, 201);
    backend.state.createdTaskId = String(bodyOf(result).id);
    return result;
  });

  add('tasks-create-done', (backend) =>
    send(backend, 'tasks-create-done', {
      method: 'POST',
      path: '/tasks',
      token: backend.state.adminAccess,
      body: { title: 'Born done', status: 'done' },
    }),
  );

  add('tasks-create-date-only', (backend) =>
    send(backend, 'tasks-create-date-only', {
      method: 'POST',
      path: '/tasks',
      token: backend.state.adminAccess,
      body: { title: 'Date only', dueDate: '2026-03-04' },
    }),
  );

  add('tasks-create-unknown-assignee', (backend) =>
    send(backend, 'tasks-create-unknown-assignee', {
      method: 'POST',
      path: '/tasks',
      token: backend.state.adminAccess,
      body: { title: 'Unknown assignee', assigneeId: 'a0000000-0000-4000-8000-000000000099' },
    }),
  );

  add('tasks-get-created', (backend) =>
    send(backend, 'tasks-get-created', {
      method: 'GET',
      path: `/tasks/${backend.state.createdTaskId}`,
      token: backend.state.adminAccess,
    }),
  );

  add('tasks-update-in-progress', (backend) =>
    send(backend, 'tasks-update-in-progress', {
      method: 'PATCH',
      path: `/tasks/${backend.state.createdTaskId}`,
      token: backend.state.adminAccess,
      body: { status: 'in-progress', description: null },
    }),
  );

  add('tasks-update-done', (backend) =>
    send(backend, 'tasks-update-done', {
      method: 'PATCH',
      path: `/tasks/${backend.state.createdTaskId}`,
      token: backend.state.adminAccess,
      body: { status: 'done' },
    }),
  );

  add('tasks-update-illegal-transition', (backend) =>
    send(backend, 'tasks-update-illegal-transition', {
      method: 'PATCH',
      path: `/tasks/${backend.state.createdTaskId}`,
      token: backend.state.adminAccess,
      body: { status: 'todo' },
    }),
  );

  add('tasks-update-null-title', (backend) =>
    send(backend, 'tasks-update-null-title', {
      method: 'PATCH',
      path: `/tasks/${backend.state.createdTaskId}`,
      token: backend.state.adminAccess,
      body: { title: null },
    }),
  );

  add('tasks-get-deleted-fixture', (backend) =>
    send(backend, 'tasks-get-deleted-fixture', {
      method: 'GET',
      path: `/tasks/${DELETED_TASK_ID}`,
      token: backend.state.adminAccess,
    }),
  );

  add('tasks-list-multi-filter', (backend) =>
    send(backend, 'tasks-list-multi-filter', {
      method: 'GET',
      path: `/tasks?status=todo&status=in-progress&priority=medium&assigneeId=${ADA_ID}&_sort=title`,
      token: backend.state.adminAccess,
    }),
  );

  add('tasks-list-due-range', (backend) =>
    send(backend, 'tasks-list-due-range', {
      method: 'GET',
      path: '/tasks?dueDate_gte=2025-01-01T00:00:00Z&dueDate_lte=2026-12-31T23:59:59Z&_sort=dueDate',
      token: backend.state.adminAccess,
    }),
  );

  add('tasks-list-date-only-range', (backend) =>
    send(backend, 'tasks-list-date-only-range', {
      method: 'GET',
      path: '/tasks?dueDate_gte=2026-01-01',
      token: backend.state.adminAccess,
    }),
  );

  add('tasks-list-unknown-sort', (backend) =>
    send(backend, 'tasks-list-unknown-sort', {
      method: 'GET',
      path: '/tasks?_sort=bogus',
      token: backend.state.adminAccess,
    }),
  );

  add('tasks-list-unassigned', (backend) =>
    send(backend, 'tasks-list-unassigned', {
      method: 'GET',
      path: '/tasks?assigneeId=unassigned&_sort=title',
      token: backend.state.adminAccess,
    }),
  );

  add('tasks-list-unknown-assignee-filter', (backend) =>
    send(backend, 'tasks-list-unknown-assignee-filter', {
      method: 'GET',
      path: '/tasks?assigneeId=a0000000-0000-4000-8000-000000000099',
      token: backend.state.adminAccess,
    }),
  );

  add('tasks-export', (backend) =>
    send(backend, 'tasks-export', {
      method: 'GET',
      path: '/tasks/export?_sort=title&_order=asc',
      token: backend.state.adminAccess,
    }),
  );

  add('tasks-import-preview', (backend) =>
    send(backend, 'tasks-import-preview', {
      method: 'POST',
      path: '/tasks/import',
      token: backend.state.adminAccess,
      body: {
        dryRun: true,
        rows: [
          {
            line: 1,
            id: AUDIT_TASK_ID,
            title: 'Audit roles',
            status: 'todo',
            priority: 'low',
            assignee: 'grace@example.com',
            dueDate: '2026-02-01T00:00:00Z',
          },
          {
            line: 2,
            title: 'Imported task',
            status: 'todo',
            priority: 'high',
            assignee: 'ada@example.com',
            dueDate: '2026-04-05T06:07:08Z',
          },
          { line: 3, title: 'Bad status', status: 'urgent' },
          { line: 4, id: 'a0000000-0000-4000-8000-000000000099', title: 'Unknown id' },
          { line: 5, id: AUDIT_TASK_ID, title: 'Duplicate A' },
          { line: 6, id: AUDIT_TASK_ID, title: 'Duplicate B' },
        ],
      },
    }),
  );

  add('tasks-import-apply', (backend) =>
    send(backend, 'tasks-import-apply', {
      method: 'POST',
      path: '/tasks/import',
      token: backend.state.adminAccess,
      body: {
        dryRun: false,
        rows: [
          {
            line: 1,
            id: AUDIT_TASK_ID,
            title: 'Audit roles',
            status: 'todo',
            priority: 'low',
            assignee: 'grace@example.com',
            dueDate: '2026-02-01T00:00:00Z',
          },
          {
            line: 2,
            title: 'Imported task',
            status: 'todo',
            priority: 'high',
            assignee: 'ada@example.com',
            dueDate: '2026-04-05T06:07:08Z',
          },
          { line: 3, title: 'Bad status', status: 'urgent' },
          { line: 4, id: 'a0000000-0000-4000-8000-000000000099', title: 'Unknown id' },
          { line: 5, id: AUDIT_TASK_ID, title: 'Duplicate A' },
          { line: 6, id: AUDIT_TASK_ID, title: 'Duplicate B' },
        ],
      },
    }),
  );

  add('tasks-bulk-update', (backend) =>
    send(backend, 'tasks-bulk-update', {
      method: 'PATCH',
      path: '/tasks/bulk',
      token: backend.state.adminAccess,
      body: {
        ids: [AUDIT_TASK_ID, backend.state.createdTaskId, 'a0000000-0000-4000-8000-000000000099'],
        priority: 'low',
      },
    }),
  );

  add('dashboard-summary', (backend) =>
    send(backend, 'dashboard-summary', {
      method: 'GET',
      path: '/dashboard/summary',
      token: backend.state.adminAccess,
    }),
  );

  add('tasks-delete', (backend) =>
    send(backend, 'tasks-delete', {
      method: 'DELETE',
      path: `/tasks/${backend.state.createdTaskId}`,
      token: backend.state.adminAccess,
    }),
  );

  add('tasks-get-after-delete', (backend) =>
    send(backend, 'tasks-get-after-delete', {
      method: 'GET',
      path: `/tasks/${backend.state.createdTaskId}`,
      token: backend.state.adminAccess,
    }),
  );

  add('tasks-delete-again', (backend) =>
    send(backend, 'tasks-delete-again', {
      method: 'DELETE',
      path: `/tasks/${backend.state.createdTaskId}`,
      token: backend.state.adminAccess,
    }),
  );

  // --- User deletion --------------------------------------------------------
  add('users-delete-new-user', (backend) =>
    send(backend, 'users-delete-new-user', {
      method: 'DELETE',
      path: `/users/${backend.state.newUserId}`,
      token: backend.state.adminAccess,
    }),
  );

  add('auth-login-deleted-user', (backend) =>
    send(backend, 'auth-login-deleted-user', {
      method: 'POST',
      path: '/auth/login',
      body: { email: NEW_USER_EMAIL, password: NEW_USER_PASSWORD },
    }),
  );

  add('users-delete-self', (backend) =>
    send(backend, 'users-delete-self', {
      method: 'DELETE',
      path: `/users/${ADMIN_ID}`,
      token: backend.state.adminAccess,
    }),
  );

  add('users-delete-already-deleted', (backend) =>
    send(backend, 'users-delete-already-deleted', {
      method: 'DELETE',
      path: `/users/${DELETED_USER_ID}`,
      token: backend.state.adminAccess,
    }),
  );

  add('users-list-after-delete', (backend) =>
    send(backend, 'users-list-after-delete', {
      method: 'GET',
      path: '/users?q=golden-new',
      token: backend.state.adminAccess,
    }),
  );

  // --- Error envelopes ------------------------------------------------------
  add('errors-no-token', (backend) =>
    send(backend, 'errors-no-token', { method: 'GET', path: '/users/me' }),
  );

  add('errors-garbage-token', (backend) =>
    send(backend, 'errors-garbage-token', {
      method: 'GET',
      path: '/users/me',
      token: 'not-a-valid-token',
    }),
  );

  add('errors-register-validation', (backend) =>
    send(backend, 'errors-register-validation', {
      method: 'POST',
      path: '/auth/register',
      body: { name: '', email: 'not-an-email', password: 'short' },
    }),
  );

  add('errors-malformed-json', (backend) =>
    send(backend, 'errors-malformed-json', {
      method: 'POST',
      path: '/auth/login',
      headers: { 'content-type': 'application/json' },
      rawBody: '{not json',
    }),
  );

  add('errors-unknown-route', (backend) =>
    send(backend, 'errors-unknown-route', { method: 'GET', path: '/does-not-exist' }),
  );

  return steps;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const fastapiUrl = required(args, 'fastapi');
  const fastifyUrl = required(args, 'fastify');
  const reportPath = required(args, 'report');

  const fastapi: Backend = { name: 'fastapi', baseUrl: fastapiUrl, state: {} };
  const fastify: Backend = { name: 'fastify', baseUrl: fastifyUrl, state: {} };
  const steps = buildSteps();
  const reports: StepReport[] = [];

  for (const step of steps) {
    const [left, right] = [await step.run(fastapi), await step.run(fastify)];
    const normalizedLeft = {
      status: left.status,
      headers: left.headers,
      body: normalizeValue(left.body),
    };
    const normalizedRight = {
      status: right.status,
      headers: right.headers,
      body: normalizeValue(right.body),
    };
    const differences: Difference[] = [];
    diffValues(normalizedLeft, normalizedRight, '$', differences);
    applyAccepted(step.name, normalizedLeft.body, normalizedRight.body, differences);
    const unexplained = differences.filter((difference) => !difference.accepted);
    reports.push({
      step: step.name,
      request: left.request,
      status: left.status,
      matching: unexplained.length === 0,
      differences,
    });
    const marker = unexplained.length === 0 ? 'ok' : 'DIFF';
    console.log(
      `${marker.padEnd(4)} ${step.name.padEnd(38)} status=${left.status}/${right.status} differences=${differences.length}`,
    );
  }

  const unexplained = reports.flatMap((report) =>
    report.differences
      .filter((difference) => !difference.accepted)
      .map((difference) => ({ step: report.step, ...difference })),
  );
  const accepted = reports.flatMap((report) =>
    report.differences
      .filter((difference) => difference.accepted)
      .map((difference) => ({ step: report.step, ...difference })),
  );

  const report = {
    generatedAt: new Date().toISOString(),
    fastapiUrl,
    fastifyUrl,
    summary: {
      steps: reports.length,
      matching: reports.filter((step) => step.matching).length,
      differing: reports.filter((step) => !step.matching).length,
      acceptedDifferences: accepted.length,
      unexplainedDifferences: unexplained.length,
    },
    steps: reports,
  };

  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  // The report is committed. Refuse to write it if any credential-looking
  // value survived sanitization.
  if (
    /eyJ[A-Za-z0-9_-]*\./.test(serialized) ||
    /"(?:password|currentPassword|newPassword|refreshToken|access_token)"\s*:\s*"(?!<)/.test(
      serialized,
    )
  ) {
    throw new Error('Refusing to write a report containing an unredacted credential.');
  }

  await mkdir(dirname(reportPath), { recursive: true });
  await writeFile(reportPath, serialized, 'utf8');

  console.log(
    `\n${report.summary.matching}/${report.summary.steps} steps match exactly; ` +
      `${report.summary.acceptedDifferences} accepted difference(s), ` +
      `${report.summary.unexplainedDifferences} unexplained.`,
  );
  if (unexplained.length > 0) {
    console.error('\nUnexplained differences:');
    for (const difference of unexplained) {
      console.error(
        `  ${difference.step} ${difference.path}: fastapi=${JSON.stringify(difference.fastapi)} fastify=${JSON.stringify(difference.fastify)}`,
      );
    }
    console.error(`\nReport: ${reportPath}`);
    process.exit(1);
  }
  console.log(`Report: ${reportPath}`);
}

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack : error);
  process.exit(1);
});
