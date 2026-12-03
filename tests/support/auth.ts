import { randomUUID } from 'node:crypto';

import type { DbClient } from '../../src/db/client.js';
import { userRoles, users } from '../../src/db/schema/index.js';
import { hashPassword } from '../../src/lib/password.js';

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

/**
 * Insert an Administrator directly.
 *
 * Administrators have no HTTP birth path (registration always yields a Member),
 * and direct seeding intentionally bypasses `stamp_creation`, so the audit
 * actors stay null exactly as the reference helpers produce.
 */
export async function createAdmin(db: DbClient, options: SeedUserOptions = {}): Promise<string> {
  return insertUser(db, {
    name: options.name ?? 'Admin',
    email: options.email ?? 'admin@example.com',
    id: options.id ?? randomUUID(),
    password: options.password ?? PASSWORD,
    roleId: 'rol_admin',
  });
}

/** Insert a soft-deleted Member directly (soft deletion over HTTP is a later ticket). */
export async function createDeletedUser(
  db: DbClient,
  options: SeedUserOptions = {},
): Promise<string> {
  return insertUser(db, {
    name: options.name ?? 'Deleted User',
    email: options.email ?? 'deleted@example.com',
    id: options.id ?? 'user-deleted',
    password: options.password ?? PASSWORD,
    roleId: 'rol_member',
    deleted: true,
  });
}

interface InsertUserOptions {
  name: string;
  email: string;
  id: string;
  password: string;
  roleId: string;
  deleted?: boolean;
}

async function insertUser(db: DbClient, options: InsertUserOptions): Promise<string> {
  const hashedPassword = await hashPassword(options.password);
  const now = new Date();

  await db.orm.transaction(async (tx) => {
    await tx.insert(users).values({
      id: options.id,
      name: options.name,
      email: options.email.trim().toLowerCase(),
      hashedPassword,
      passwordVersion: 0,
      createdAt: now,
      updatedAt: now,
      ...(options.deleted === true ? { deletedAt: now } : {}),
    });
    await tx.insert(userRoles).values({ userId: options.id, roleId: options.roleId });
  });

  return options.id;
}
