import { randomUUID } from 'node:crypto';

import type { AppInstance } from '../../src/app.js';
import type { DbClient } from '../../src/db/client.js';
import {
  ADMIN_ROLE_ID,
  MEMBER_ROLE_ID,
  userRoles,
  users,
} from '../../src/db/schema/index.js';
import { hashPassword } from '../../src/lib/password.js';
import { api } from './request.js';

/** Canonical password used by every auth test (mirrors the Python helpers). */
export const PASSWORD = 'correct horse battery staple';

/** Return the bearer authorization header for `token`. */
export function auth(token: string): { authorization: string } {
  return { authorization: `Bearer ${token}` };
}

export interface SeedUserOptions {
  name?: string;
  email?: string;
  id?: string;
  password?: string;
}

export interface CreateUserOptions extends SeedUserOptions {
  /** Roles to link; `null` entries are skipped (mirrors the Python helper). */
  roleIds?: Array<string | null>;
  /** Fixed creation instant, used by createdAt sort tests. */
  createdAt?: Date;
  deleted?: boolean;
}

/**
 * Insert a User directly with an explicit Role set.
 *
 * This bypasses `stamp_creation`, so audit actors stay null exactly as the
 * reference helpers produce. It is the only way to seed an Administrator or a
 * Deleted row because both have no HTTP birth path.
 */
export async function createUser(
  db: DbClient,
  options: CreateUserOptions = {},
): Promise<string> {
  const id = options.id ?? randomUUID();
  const hashedPassword = await hashPassword(options.password ?? PASSWORD);
  const now = options.createdAt ?? new Date();
  const roleIds = options.roleIds ?? [MEMBER_ROLE_ID];

  await db.orm.transaction(async (tx) => {
    await tx.insert(users).values({
      id,
      name: options.name ?? 'Ada Lovelace',
      email: (options.email ?? 'ada@example.com').trim().toLowerCase(),
      hashedPassword,
      passwordVersion: 0,
      createdAt: now,
      updatedAt: now,
      ...(options.deleted === true ? { deletedAt: now } : {}),
    });
    const links = roleIds
      .filter((roleId): roleId is string => roleId !== null)
      .map((roleId) => ({ userId: id, roleId }));
    if (links.length > 0) {
      await tx.insert(userRoles).values(links);
    }
  });

  return id;
}

/**
 * Insert an Administrator directly.
 *
 * Administrators have no HTTP birth path (registration always yields a Member),
 * and direct seeding intentionally bypasses `stamp_creation`, so the audit
 * actors stay null exactly as the reference helpers produce.
 */
export async function createAdmin(db: DbClient, options: SeedUserOptions = {}): Promise<string> {
  return createUser(db, {
    name: options.name ?? 'Admin',
    email: options.email ?? 'admin@example.com',
    id: options.id ?? randomUUID(),
    password: options.password ?? PASSWORD,
    roleIds: [ADMIN_ROLE_ID],
  });
}

/**
 * Seed an Administrator directly, log in, and return its access token.
 *
 * Administrators are born via the seed, never `/register`.
 */
export async function adminToken(app: AppInstance, db: DbClient): Promise<string> {
  await createAdmin(db);
  return tokenFor(app, 'admin@example.com');
}

/** Register a Member and return its access token. */
export async function memberToken(app: AppInstance, email = 'ada@example.com'): Promise<string> {
  const response = await api(app).post('/api/v1/auth/register', {
    payload: { name: 'Ada Lovelace', email, password: PASSWORD },
  });
  if (response.statusCode !== 201) {
    throw new Error(`Member registration failed with ${response.statusCode}: ${response.body}`);
  }
  return response.json().accessToken;
}

/** Log in an existing User and return its access token. */
export async function tokenFor(app: AppInstance, email: string): Promise<string> {
  const response = await api(app).post('/api/v1/auth/login', {
    payload: { email, password: PASSWORD },
  });
  if (response.statusCode !== 200) {
    throw new Error(`Login failed with ${response.statusCode}: ${response.body}`);
  }
  return response.json().accessToken;
}

/** Insert a soft-deleted Member directly (soft deletion over HTTP is a later ticket). */
export async function createDeletedUser(
  db: DbClient,
  options: SeedUserOptions = {},
): Promise<string> {
  return createUser(db, {
    name: options.name ?? 'Deleted User',
    email: options.email ?? 'deleted@example.com',
    id: options.id ?? 'user-deleted',
    password: options.password ?? PASSWORD,
    roleIds: [MEMBER_ROLE_ID],
    deleted: true,
  });
}
