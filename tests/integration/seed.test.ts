import { describe, expect, it } from 'vitest';

import type { Config } from '../../src/config/index.js';
import { seedDatabase } from '../../src/db/seed.js';
import { verifyPassword } from '../../src/lib/password.js';
import { useTestApp } from '../support/app.js';

const SYSTEM_ROLE_TIMESTAMP = new Date('2024-01-01T00:00:00.000Z');

interface RoleRow {
  id: string;
  title: string;
  description: string | null;
  status: string;
  created_at: Date;
  updated_at: Date;
  created_by: string | null;
  updated_by: string | null;
  deleted_by: string | null;
  deleted_at: Date | null;
}

interface UserRow {
  id: string;
  name: string;
  email: string;
  hashed_password: string | null;
  google_sub: string | null;
  password_version: number;
  created_at: Date;
  updated_at: Date;
  created_by: string | null;
  updated_by: string | null;
  deleted_by: string | null;
  deleted_at: Date | null;
}

async function roles(getApp: ReturnType<typeof useTestApp>): Promise<RoleRow[]> {
  const result = await getApp().db.pool.query<RoleRow>(
    `SELECT id, title, description, status, created_at, updated_at,
            created_by, updated_by, deleted_by, deleted_at
       FROM roles ORDER BY id`,
  );
  return result.rows;
}

async function users(getApp: ReturnType<typeof useTestApp>): Promise<UserRow[]> {
  const result = await getApp().db.pool.query<UserRow>(
    `SELECT id, name, email, hashed_password, google_sub, password_version,
            created_at, updated_at, created_by, updated_by, deleted_by, deleted_at
       FROM users ORDER BY email, id`,
  );
  return result.rows;
}

async function links(getApp: ReturnType<typeof useTestApp>): Promise<{ role_id: string }[]> {
  const result = await getApp().db.pool.query<{ role_id: string }>(
    `SELECT role_id FROM user_roles ORDER BY role_id`,
  );
  return result.rows;
}

function adminConfig(getApp: ReturnType<typeof useTestApp>): Config {
  return {
    ...getApp().config,
    adminName: 'Root Admin',
    adminEmail: '  ADMIN@Example.com ',
    adminPassword: 'admin-password-123',
  };
}

describe('db:seed', () => {
  const getApp = useTestApp();

  it('creates exactly the two System Roles with fixed identities, then changes nothing', async () => {
    const config: Config = {
      ...getApp().config,
      adminEmail: undefined,
      adminPassword: undefined,
    };

    const first = await seedDatabase(getApp().db, config);
    expect(first.systemRoles).toBe(2);
    expect(first.administrators).toBe(0);

    const firstRoles = await roles(getApp);
    expect(firstRoles.map((role) => [role.id, role.title, role.description, role.status])).toEqual([
      ['rol_admin', 'Administrator', 'Full access to workspace administration.', 'active'],
      ['rol_member', 'Member', 'Standard workspace member.', 'active'],
    ]);
    for (const role of firstRoles) {
      expect(role.created_at).toEqual(SYSTEM_ROLE_TIMESTAMP);
      expect(role.updated_at).toEqual(SYSTEM_ROLE_TIMESTAMP);
      expect(role.created_by).toBeNull();
      expect(role.updated_by).toBeNull();
      expect(role.deleted_by).toBeNull();
      expect(role.deleted_at).toBeNull();
    }

    const second = await seedDatabase(getApp().db, config);
    expect(second.systemRoles).toBe(0);
    expect(await roles(getApp)).toEqual(firstRoles);
    expect(await users(getApp)).toEqual([]);
  });

  it('creates the first Administrator with normalized email, an Argon2id hash, and rol_admin', async () => {
    const result = await seedDatabase(getApp().db, adminConfig(getApp));
    expect(result.systemRoles).toBe(2);
    expect(result.administrators).toBe(1);

    const [admin] = await users(getApp);
    expect(admin).toBeDefined();
    expect(admin?.name).toBe('Root Admin');
    expect(admin?.email).toBe('admin@example.com');
    expect(admin?.hashed_password).toMatch(/^\$argon2id\$/);
    expect(admin?.hashed_password).not.toBe('admin-password-123');
    expect(await verifyPassword(admin?.hashed_password ?? '', 'admin-password-123')).toBe(true);
    expect(admin?.password_version).toBe(0);
    expect(admin?.created_by).toBeNull();
    expect(admin?.updated_by).toBeNull();
    expect(admin?.deleted_by).toBeNull();
    expect(admin?.deleted_at).toBeNull();
    expect(await links(getApp)).toEqual([{ role_id: 'rol_admin' }]);
  });

  it('is idempotent: a second run changes no row', async () => {
    const config = adminConfig(getApp);
    await seedDatabase(getApp().db, config);

    const roleSnapshot = await roles(getApp);
    const userSnapshot = await users(getApp);
    const linkSnapshot = await links(getApp);

    const second = await seedDatabase(getApp().db, config);
    expect(second.systemRoles).toBe(0);
    expect(second.administrators).toBe(0);

    expect(await roles(getApp)).toEqual(roleSnapshot);
    expect(await users(getApp)).toEqual(userSnapshot);
    expect(await links(getApp)).toEqual(linkSnapshot);
  });

  it('recreates a deleted Administrator as a new live User', async () => {
    const config = adminConfig(getApp);
    await seedDatabase(getApp().db, config);
    const [original] = await users(getApp);

    await getApp().db.pool.query(`UPDATE users SET deleted_at = now() WHERE id = $1`, [
      original?.id,
    ]);
    await seedDatabase(getApp().db, config);

    const all = await users(getApp);
    expect(all).toHaveLength(2);
    const live = all.filter((user) => user.deleted_at === null);
    expect(live).toHaveLength(1);
    expect(live[0]?.id).not.toBe(original?.id);
    expect(live[0]?.email).toBe('admin@example.com');
    expect(await links(getApp)).toEqual([{ role_id: 'rol_admin' }, { role_id: 'rol_admin' }]);
  });

  it('requires ADMIN_EMAIL and ADMIN_PASSWORD together and a valid password', async () => {
    const emailOnly: Config = {
      ...getApp().config,
      adminEmail: 'admin@example.com',
      adminPassword: undefined,
    };
    await expect(seedDatabase(getApp().db, emailOnly)).rejects.toThrow(/together/i);

    const shortPassword: Config = {
      ...getApp().config,
      adminEmail: 'admin@example.com',
      adminPassword: 'short',
    };
    await expect(seedDatabase(getApp().db, shortPassword)).rejects.toThrow(/at least 8/i);
  });
});
