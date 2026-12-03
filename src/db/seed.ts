import 'dotenv/config';

import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

import { and, eq, inArray, isNull } from 'drizzle-orm';

import type { Config } from '../config/index.js';
import { loadConfig } from '../config/index.js';
import { hashPassword, validatePassword } from '../lib/password.js';
import { createDbClient, type DbClient } from './client.js';
import {
  ADMIN_ROLE_ID,
  MEMBER_ROLE_ID,
  roles,
  SYSTEM_ROLE_IDS,
  userRoles,
  users,
} from './schema/index.js';

/** Fixed instant keeps the seeded System Roles deterministic across runs. */
export const SYSTEM_ROLE_TIMESTAMP = new Date('2024-01-01T00:00:00.000Z');

interface SystemRoleSeed {
  id: string;
  title: string;
  description: string;
  status: string;
}

export const SYSTEM_ROLE_SEEDS: readonly SystemRoleSeed[] = [
  {
    id: ADMIN_ROLE_ID,
    title: 'Administrator',
    description: 'Full access to workspace administration.',
    status: 'active',
  },
  {
    id: MEMBER_ROLE_ID,
    title: 'Member',
    description: 'Standard workspace member.',
    status: 'active',
  },
];

export interface SeedResult {
  systemRoles: number;
  administrators: number;
  skippedReason?: string;
}

/** Lowercase and trim an email for case-insensitive uniqueness. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Ensure the two System Roles exist, idempotently.
 *
 * The id lookup is intentionally unfiltered (no `deleted_at` predicate): System
 * Roles cannot be Deleted through the API, and filtering would make a Deleted
 * row invisible to the check, forcing a primary-key conflict on reinsertion.
 */
export async function seedSystemRoles(db: DbClient): Promise<number> {
  const existing = await db.orm
    .select({ id: roles.id })
    .from(roles)
    .where(inArray(roles.id, [...SYSTEM_ROLE_IDS]));
  const existingIds = new Set(existing.map((role) => role.id));
  const missing = SYSTEM_ROLE_SEEDS.filter((role) => !existingIds.has(role.id));

  if (missing.length > 0) {
    await db.orm.insert(roles).values(
      missing.map((role) => ({
        id: role.id,
        title: role.title,
        description: role.description,
        status: role.status,
        createdAt: SYSTEM_ROLE_TIMESTAMP,
        updatedAt: SYSTEM_ROLE_TIMESTAMP,
      })),
    );
  }

  return missing.length;
}

interface SeedAdminResult {
  administrators: number;
  skippedReason?: string;
}

/**
 * Create the first Administrator from configuration, idempotently.
 *
 * Registration always produces a Member, so this is the only way an
 * Administrator is born. ADMIN_EMAIL and ADMIN_PASSWORD must be set together.
 */
export async function seedAdmin(db: DbClient, config: Config): Promise<SeedAdminResult> {
  const email = normalizeEmail(config.adminEmail ?? '');
  const password = config.adminPassword ?? '';

  if (email === '' && password === '') {
    return {
      administrators: 0,
      skippedReason: 'ADMIN_EMAIL and ADMIN_PASSWORD are not configured',
    };
  }
  if (email === '' || password === '') {
    throw new Error('ADMIN_EMAIL and ADMIN_PASSWORD must be set together.');
  }
  validatePassword(password);

  const existing = await db.orm
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.email, email), isNull(users.deletedAt)))
    .limit(1);
  if (existing.length > 0) {
    return { administrators: 0 };
  }

  const administratorRole = await db.orm
    .select({ id: roles.id })
    .from(roles)
    .where(eq(roles.id, ADMIN_ROLE_ID))
    .limit(1);
  if (administratorRole.length === 0) {
    throw new Error('The Administrator System Role is not seeded.');
  }

  const hashedPassword = await hashPassword(password);
  const now = new Date();
  const userId = randomUUID();

  await db.orm.transaction(async (tx) => {
    await tx.insert(users).values({
      id: userId,
      name: config.adminName,
      email,
      hashedPassword,
      passwordVersion: 0,
      createdAt: now,
      updatedAt: now,
    });
    await tx.insert(userRoles).values({ userId, roleId: ADMIN_ROLE_ID });
  });

  return { administrators: 1 };
}

/** Idempotent seed of System Roles and the first Administrator. */
export async function seedDatabase(db: DbClient, config: Config): Promise<SeedResult> {
  const systemRoles = await seedSystemRoles(db);
  const admin = await seedAdmin(db, config);

  return {
    systemRoles,
    administrators: admin.administrators,
    ...(admin.skippedReason === undefined ? {} : { skippedReason: admin.skippedReason }),
  };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const db = createDbClient({
    connectionString: config.databaseUrl,
    max: config.dbPoolMax,
    schema: config.dbSchema,
  });

  try {
    const result = await seedDatabase(db, config);
    console.log(
      `Seed complete: ${result.systemRoles} system role(s), ${result.administrators} administrator(s).`,
    );
    if (result.skippedReason !== undefined) {
      console.log(`Administrator seed skipped: ${result.skippedReason}.`);
    }
  } finally {
    await db.close();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
