import { randomUUID } from 'node:crypto';

import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import type { AppInstance } from '../../src/app.js';
import type { DbClient } from '../../src/db/client.js';
import {
  ADMIN_ROLE_ID,
  MEMBER_ROLE_ID,
  roles,
  tasks,
} from '../../src/db/schema/index.js';
import {
  adminToken,
  auth,
  createAdmin,
  PASSWORD,
  tokenFor,
} from '../support/auth.js';
import { useTestApp } from '../support/app.js';
import { assertContractResponse } from '../support/contract.js';
import { api } from '../support/request.js';

const USERS_URL = '/api/v1/users';
const ROLES_URL = '/api/v1/roles';
const TASKS_URL = '/api/v1/tasks';

interface RegisteredUser {
  id: string;
  accessToken: string;
  refreshToken: string;
}

interface RoleBody {
  id: string;
  title: string;
  status: 'active' | 'inactive';
}

async function register(
  app: AppInstance,
  options: { name?: string; email?: string } = {},
): Promise<RegisteredUser> {
  const response = await api(app).post('/api/v1/auth/register', {
    payload: {
      name: options.name ?? 'Ada Lovelace',
      email: options.email ?? 'ada@example.com',
      password: PASSWORD,
    },
  });
  expect(response.statusCode).toBe(201);
  const body = response.json();
  return {
    id: body.user.id,
    accessToken: body.accessToken,
    refreshToken: body.refreshToken,
  };
}

async function newRole(
  app: AppInstance,
  token: string,
  options: { title: string; status?: 'active' | 'inactive' },
): Promise<RoleBody> {
  const payload: Record<string, unknown> = { title: options.title };
  if (options.status !== undefined) {
    payload.status = options.status;
  }
  const response = await api(app).post(ROLES_URL, { payload, headers: auth(token) });
  expect(response.statusCode).toBe(201);
  return response.json();
}

function setRoles(
  app: AppInstance,
  token: string,
  userId: string,
  roleIds: string[],
) {
  return api(app).put(`${USERS_URL}/${userId}/roles`, {
    payload: { roleIds },
    headers: auth(token),
  });
}

async function me(app: AppInstance, token: string): Promise<Record<string, unknown>> {
  const response = await api(app).get(`${USERS_URL}/me`, { headers: auth(token) });
  expect(response.statusCode).toBe(200);
  return response.json();
}

async function setRoleStatus(
  db: DbClient,
  roleId: string,
  status: 'active' | 'inactive',
): Promise<void> {
  await db.orm.update(roles).set({ status }).where(eq(roles.id, roleId));
}

async function createTask(
  app: AppInstance,
  token: string,
  assigneeId: string | null,
  title = 'A task',
): Promise<Record<string, unknown>> {
  const payload: Record<string, unknown> = { title };
  if (assigneeId !== null) {
    payload.assigneeId = assigneeId;
  }
  const response = await api(app).post(TASKS_URL, { payload, headers: auth(token) });
  expect(response.statusCode).toBe(201);
  return response.json();
}

describe('PUT /api/v1/users/{id}/roles', () => {
  const getApp = useTestApp({ seedRoles: true });

  it('replaces the whole role set and returns roles sorted by title', async () => {
    const app = getApp().app;
    const token = await adminToken(app, getApp().db);
    const member = await register(app);
    const editor = await newRole(app, token, { title: 'Editor' });
    const reviewer = await newRole(app, token, { title: 'Reviewer' });

    const response = await setRoles(app, token, member.id, [reviewer.id, editor.id]);

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.id).toBe(member.id);
    expect(body.roles).toEqual([
      { id: editor.id, title: 'Editor', status: 'active' },
      { id: reviewer.id, title: 'Reviewer', status: 'active' },
    ]);
    await assertContractResponse('updateUserRoles', 200, body);

    // The Member link was replaced, not added to.
    const noMember = await api(app).get(`${USERS_URL}?roleId=${MEMBER_ROLE_ID}`, {
      headers: auth(token),
    });
    expect(noMember.json()).toEqual([]);
    const filtered = await api(app).get(`${USERS_URL}?roleId=${editor.id}`, {
      headers: auth(token),
    });
    expect(filtered.json().map((user: { id: string }) => user.id)).toEqual([member.id]);
  });

  it('stamps the audit pair even for a no-op replacement', async () => {
    const app = getApp().app;
    const token = await adminToken(app, getApp().db);
    const adminId = (await me(app, token)).id as string;
    const member = await register(app);

    const first = await setRoles(app, token, member.id, [MEMBER_ROLE_ID]);
    const second = await setRoles(app, token, member.id, [MEMBER_ROLE_ID]);

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    const body = second.json();
    expect(body.roles).toEqual([
      { id: MEMBER_ROLE_ID, title: 'Member', status: 'active' },
    ]);
    expect(body.updatedBy).toBe(adminId);
    expect(body.createdAt).toBe(first.json().createdAt);
    expect(body.updatedAt).not.toBe(first.json().updatedAt);
  });

  it('records the acting administrator as updater and preserves creation audit', async () => {
    const app = getApp().app;
    const adminId = await createAdmin(getApp().db);
    const member = await register(app);
    const before = (await me(app, member.accessToken)) as Record<string, unknown>;
    const token = await tokenFor(app, 'admin@example.com');

    const response = await setRoles(app, token, member.id, [ADMIN_ROLE_ID]);

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.createdBy).toBe(member.id);
    expect(body.updatedBy).toBe(adminId);
    expect(body.createdAt).toBe(before.createdAt);
    expect(body.updatedAt).not.toBe(before.updatedAt);
  });

  it('assigns a custom active role and makes it filterable', async () => {
    const app = getApp().app;
    const token = await adminToken(app, getApp().db);
    const member = await register(app);
    const engineer = await newRole(app, token, { title: 'Engineer' });

    const response = await setRoles(app, token, member.id, [engineer.id]);

    expect(response.statusCode).toBe(200);
    expect(response.json().roles).toEqual([
      { id: engineer.id, title: 'Engineer', status: 'active' },
    ]);
    const filtered = await api(app).get(`${USERS_URL}?roleId=${engineer.id}`, {
      headers: auth(token),
    });
    expect(filtered.json().map((user: { id: string }) => user.id)).toEqual([member.id]);
  });

  it('rejects structurally invalid bodies with 400 invalid_request', async () => {
    const app = getApp().app;
    const token = await adminToken(app, getApp().db);
    const member = await register(app);
    const url = `${USERS_URL}/${member.id}/roles`;
    const rawHeaders = { ...auth(token), 'content-type': 'application/json' };

    const responses = [
      await api(app).put(url, { payload: '{not json', headers: rawHeaders }),
      await api(app).put(url, { payload: '[]', headers: rawHeaders }),
      await api(app).put(url, { payload: {}, headers: auth(token) }),
      await api(app).put(url, {
        payload: { roleIds: 'rol_member' },
        headers: auth(token),
      }),
      await api(app).put(url, { payload: { roleIds: [1] }, headers: auth(token) }),
      await api(app).put(url, { payload: { roleIds: [''] }, headers: auth(token) }),
    ];

    for (const response of responses) {
      expect(response.statusCode).toBe(400);
      expect(response.json().code).toBe('invalid_request');
      await assertContractResponse('updateUserRoles', 400, response.json());
    }
  });

  it('rejects an empty role set with empty_roles', async () => {
    const app = getApp().app;
    const token = await adminToken(app, getApp().db);
    const member = await register(app);

    const response = await setRoles(app, token, member.id, []);

    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('empty_roles');
    expect(response.json().title).toBe('Role set cannot be empty');
  });

  it('rejects duplicate role ids', async () => {
    const app = getApp().app;
    const token = await adminToken(app, getApp().db);
    const member = await register(app);
    const editor = await newRole(app, token, { title: 'Editor' });

    const response = await setRoles(app, token, member.id, [editor.id, editor.id]);

    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('duplicate_roles');
  });

  it('checks duplicates before unknown roles', async () => {
    const app = getApp().app;
    const token = await adminToken(app, getApp().db);
    const member = await register(app);

    const response = await setRoles(app, token, member.id, [
      'rol_missing',
      'rol_missing',
    ]);

    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('duplicate_roles');
  });

  it('rejects unknown role ids and treats Deleted roles as unknown', async () => {
    const app = getApp().app;
    const token = await adminToken(app, getApp().db);
    const member = await register(app);
    const unknown = await setRoles(app, token, member.id, ['rol_missing']);
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json().code).toBe('unknown_role');

    const editor = await newRole(app, token, { title: 'Editor' });
    const deleted = await api(app).delete(`${ROLES_URL}/${editor.id}`, {
      headers: auth(token),
    });
    expect(deleted.statusCode).toBe(204);

    const response = await setRoles(app, token, member.id, [editor.id]);

    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('unknown_role');
  });

  it('checks unknown roles before newly added inactive roles', async () => {
    const app = getApp().app;
    const token = await adminToken(app, getApp().db);
    const member = await register(app);
    const retired = await newRole(app, token, { title: 'Retired', status: 'inactive' });

    const response = await setRoles(app, token, member.id, [
      retired.id,
      'rol_missing',
    ]);

    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('unknown_role');
  });

  it('rejects newly added inactive roles', async () => {
    const app = getApp().app;
    const token = await adminToken(app, getApp().db);
    const member = await register(app);
    const retired = await newRole(app, token, { title: 'Retired', status: 'inactive' });

    const response = await setRoles(app, token, member.id, [retired.id]);

    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('inactive_role');
  });

  it('allows an already-held inactive role to remain', async () => {
    const app = getApp().app;
    const token = await adminToken(app, getApp().db);
    const member = await register(app);
    const retired = await newRole(app, token, { title: 'Retired' });

    const assigned = await setRoles(app, token, member.id, [retired.id]);
    expect(assigned.statusCode).toBe(200);
    await setRoleStatus(getApp().db, retired.id, 'inactive');

    const response = await setRoles(app, token, member.id, [retired.id]);

    expect(response.statusCode).toBe(200);
    expect(response.json().roles).toEqual([
      { id: retired.id, title: 'Retired', status: 'inactive' },
    ]);
  });

  it('requires authentication', async () => {
    const response = await api(getApp().app).put(`${USERS_URL}/some-id/roles`, {
      payload: { roleIds: [MEMBER_ROLE_ID] },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('unauthorized');
  });

  it('is forbidden for non-administrators', async () => {
    const app = getApp().app;
    const member = await register(app);

    const response = await setRoles(app, member.accessToken, member.id, [MEMBER_ROLE_ID]);

    expect(response.statusCode).toBe(403);
    expect(response.json().code).toBe('forbidden');
  });

  it('returns 404 for an unknown or Deleted target', async () => {
    const app = getApp().app;
    const token = await adminToken(app, getApp().db);

    const unknown = await setRoles(
      app,
      token,
      '00000000-0000-0000-0000-000000000000',
      [MEMBER_ROLE_ID],
    );
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().code).toBe('not_found');

    const member = await register(app);
    expect(
      (await api(app).delete(`${USERS_URL}/${member.id}`, { headers: auth(token) }))
        .statusCode,
    ).toBe(204);
    const deleted = await setRoles(app, token, member.id, [MEMBER_ROLE_ID]);
    expect(deleted.statusCode).toBe(404);
    expect(deleted.json().code).toBe('not_found');
  });

  it('rejects demoting the last administrator with 409 last_administrator', async () => {
    const app = getApp().app;
    const token = await adminToken(app, getApp().db);
    const adminId = (await me(app, token)).id as string;

    const response = await setRoles(app, token, adminId, [MEMBER_ROLE_ID]);

    expect(response.statusCode).toBe(409);
    const body = response.json();
    expect(body.code).toBe('last_administrator');
    expect(body.title).toBe('Last administrator');
    await assertContractResponse('updateUserRoles', 409, body);
    expect((await me(app, token)).roles).toEqual([
      { id: ADMIN_ROLE_ID, title: 'Administrator', status: 'active' },
    ]);
  });

  it('allows self-demotion when another administrator remains, effective immediately', async () => {
    const app = getApp().app;
    await createAdmin(getApp().db, { name: 'Admin One', email: 'admin1@example.com' });
    await createAdmin(getApp().db, { name: 'Admin Two', email: 'admin2@example.com' });
    const token = await tokenFor(app, 'admin1@example.com');
    const adminId = (await me(app, token)).id as string;

    const response = await setRoles(app, token, adminId, [MEMBER_ROLE_ID]);

    expect(response.statusCode).toBe(200);
    expect(response.json().roles).toEqual([
      { id: MEMBER_ROLE_ID, title: 'Member', status: 'active' },
    ]);

    // The next request reloads the User: the token is not reissued.
    const forbidden = await setRoles(app, token, adminId, [MEMBER_ROLE_ID]);
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json().code).toBe('forbidden');
  });

  it('can demote another administrator when two exist', async () => {
    const app = getApp().app;
    await createAdmin(getApp().db, { name: 'Admin One', email: 'admin1@example.com' });
    const admin2Id = await createAdmin(getApp().db, {
      name: 'Admin Two',
      email: 'admin2@example.com',
    });
    const token = await tokenFor(app, 'admin1@example.com');

    const response = await setRoles(app, token, admin2Id, [MEMBER_ROLE_ID]);

    expect(response.statusCode).toBe(200);
    expect(response.json().roles).toEqual([
      { id: MEMBER_ROLE_ID, title: 'Member', status: 'active' },
    ]);
  });

  it('no longer serves the legacy single-role endpoint', async () => {
    const app = getApp().app;
    const token = await adminToken(app, getApp().db);
    const member = await register(app);

    const response = await api(app).patch(`${USERS_URL}/${member.id}/role`, {
      payload: { roleId: MEMBER_ROLE_ID },
      headers: auth(token),
    });

    expect(response.statusCode).toBe(404);
    expect(response.json().code).toBe('not_found');
  });
});

describe('DELETE /api/v1/users/{id}', () => {
  const getApp = useTestApp({ seedRoles: true });

  it('soft-deletes a member, unassigns their tasks, and leaves the tasks alive', async () => {
    const app = getApp().app;
    await createAdmin(getApp().db);
    const member = await register(app);
    const token = await tokenFor(app, 'admin@example.com');
    const task = await createTask(app, member.accessToken, member.id);

    const response = await api(app).delete(`${USERS_URL}/${member.id}`, {
      headers: auth(token),
    });

    expect(response.statusCode).toBe(204);
    expect(response.body).toBe('');

    const login = await api(app).post('/api/v1/auth/login', {
      payload: { email: 'ada@example.com', password: PASSWORD },
    });
    expect(login.statusCode).toBe(401);

    const fetched = await api(app).get(`${TASKS_URL}/${task.id}`, {
      headers: auth(token),
    });
    expect(fetched.statusCode).toBe(200);
    expect(fetched.json().assigneeId).toBeNull();
  });

  it('advances the task audit pair with the acting administrator', async () => {
    const app = getApp().app;
    const adminId = await createAdmin(getApp().db);
    const member = await register(app);
    const token = await tokenFor(app, 'admin@example.com');
    const before = await createTask(app, member.accessToken, member.id);

    const deleted = await api(app).delete(`${USERS_URL}/${member.id}`, {
      headers: auth(token),
    });
    expect(deleted.statusCode).toBe(204);

    const fetched = await api(app).get(`${TASKS_URL}/${before.id}`, {
      headers: auth(token),
    });
    expect(fetched.statusCode).toBe(200);
    const after = fetched.json();
    expect(after.assigneeId).toBeNull();
    expect(after.updatedBy).toBe(adminId);
    expect(new Date(after.updatedAt).getTime()).toBeGreaterThan(
      new Date(before.updatedAt as string).getTime(),
    );
  });

  it('unassigns tasks that are themselves Deleted', async () => {
    const app = getApp().app;
    const adminId = await createAdmin(getApp().db);
    const member = await register(app);
    const token = await tokenFor(app, 'admin@example.com');
    const now = new Date();
    const taskId = randomUUID();
    await getApp().db.orm.insert(tasks).values({
      id: taskId,
      title: 'Already deleted',
      status: 'todo',
      assigneeId: member.id,
      createdAt: now,
      updatedAt: now,
      deletedAt: now,
    });

    const response = await api(app).delete(`${USERS_URL}/${member.id}`, {
      headers: auth(token),
    });
    expect(response.statusCode).toBe(204);

    const [row] = await getApp().db.orm
      .select()
      .from(tasks)
      .where(eq(tasks.id, taskId));
    expect(row?.assigneeId).toBeNull();
    expect(row?.updatedBy).toBe(adminId);
    expect(row?.deletedAt).not.toBeNull();
  });

  it('is forbidden for non-administrators', async () => {
    const app = getApp().app;
    const adminId = await createAdmin(getApp().db);
    const member = await register(app);

    const response = await api(app).delete(`${USERS_URL}/${adminId}`, {
      headers: auth(member.accessToken),
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().code).toBe('forbidden');
  });

  it('forbids self-deletion even when another administrator remains', async () => {
    const app = getApp().app;
    const admin1Id = await createAdmin(getApp().db, {
      name: 'Admin One',
      email: 'admin1@example.com',
    });
    await createAdmin(getApp().db, { name: 'Admin Two', email: 'admin2@example.com' });
    const token = await tokenFor(app, 'admin1@example.com');

    const response = await api(app).delete(`${USERS_URL}/${admin1Id}`, {
      headers: auth(token),
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().code).toBe('forbidden');
    expect(response.json().detail).toBe('An admin cannot delete their own account.');
  });

  it('forbids deleting the last live administrator', async () => {
    const app = getApp().app;
    const adminId = await createAdmin(getApp().db);
    const token = await tokenFor(app, 'admin@example.com');

    const response = await api(app).delete(`${USERS_URL}/${adminId}`, {
      headers: auth(token),
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().code).toBe('forbidden');
    expect(response.json().detail).toBe('Cannot delete the last admin.');
  });

  it('deletes another administrator when they are not the last', async () => {
    const app = getApp().app;
    await createAdmin(getApp().db, { name: 'Admin One', email: 'admin1@example.com' });
    const admin2Id = await createAdmin(getApp().db, {
      name: 'Admin Two',
      email: 'admin2@example.com',
    });
    const token = await tokenFor(app, 'admin1@example.com');

    const response = await api(app).delete(`${USERS_URL}/${admin2Id}`, {
      headers: auth(token),
    });

    expect(response.statusCode).toBe(204);
  });

  it('returns 404 for an unknown user and 401 without a token', async () => {
    const app = getApp().app;
    const token = await adminToken(app, getApp().db);

    const unknown = await api(app).delete(
      `${USERS_URL}/00000000-0000-0000-0000-000000000000`,
      { headers: auth(token) },
    );
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().code).toBe('not_found');
    await assertContractResponse('deleteUser', 404, unknown.json());

    const anonymous = await api(app).delete(`${USERS_URL}/some-id`);
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json().code).toBe('unauthorized');
  });

  it('hides the Deleted user from reads and makes repeated mutations 404', async () => {
    const app = getApp().app;
    await createAdmin(getApp().db);
    const member = await register(app);
    const token = await tokenFor(app, 'admin@example.com');

    expect(
      (await api(app).delete(`${USERS_URL}/${member.id}`, { headers: auth(token) }))
        .statusCode,
    ).toBe(204);

    const listing = await api(app).get(USERS_URL, { headers: auth(token) });
    expect(listing.headers['x-total-count']).toBe('1');
    expect(listing.json().map((user: { email: string }) => user.email)).toEqual([
      'admin@example.com',
    ]);

    const searched = await api(app).get(`${USERS_URL}?q=ada@example.com`, {
      headers: auth(token),
    });
    expect(searched.headers['x-total-count']).toBe('0');
    expect(searched.json()).toEqual([]);

    const roleChange = await setRoles(app, token, member.id, [MEMBER_ROLE_ID]);
    expect(roleChange.statusCode).toBe(404);

    const repeated = await api(app).delete(`${USERS_URL}/${member.id}`, {
      headers: auth(token),
    });
    expect(repeated.statusCode).toBe(404);
  });

  it('rejects a Deleted user access token, login, refresh, and logout', async () => {
    const app = getApp().app;
    await createAdmin(getApp().db);
    const member = await register(app);
    const token = await tokenFor(app, 'admin@example.com');

    expect(
      (await api(app).delete(`${USERS_URL}/${member.id}`, { headers: auth(token) }))
        .statusCode,
    ).toBe(204);

    const meAfter = await api(app).get(`${USERS_URL}/me`, {
      headers: auth(member.accessToken),
    });
    expect(meAfter.statusCode).toBe(401);
    expect(meAfter.json().code).toBe('unauthorized');

    const login = await api(app).post('/api/v1/auth/login', {
      payload: { email: 'ada@example.com', password: PASSWORD },
    });
    expect(login.statusCode).toBe(401);
    expect(login.json().code).toBe('invalid_credentials');

    const refresh = await api(app).post('/api/v1/auth/refresh', {
      payload: { refreshToken: member.refreshToken },
    });
    expect(refresh.statusCode).toBe(401);
    expect(refresh.json().code).toBe('unauthorized');

    const logout = await api(app).post('/api/v1/auth/logout', {
      headers: auth(member.accessToken),
    });
    expect(logout.statusCode).toBe(401);
    expect(logout.json().code).toBe('unauthorized');
  });

  it('ignores Deleted administrators for the last-administrator guard', async () => {
    const app = getApp().app;
    const admin1Id = await createAdmin(getApp().db, {
      name: 'Admin One',
      email: 'admin1@example.com',
    });
    const admin2Id = await createAdmin(getApp().db, {
      name: 'Admin Two',
      email: 'admin2@example.com',
    });
    const token = await tokenFor(app, 'admin1@example.com');

    expect(
      (await api(app).delete(`${USERS_URL}/${admin2Id}`, { headers: auth(token) }))
        .statusCode,
    ).toBe(204);

    const demote = await setRoles(app, token, admin1Id, [MEMBER_ROLE_ID]);
    expect(demote.statusCode).toBe(409);
    expect(demote.json().code).toBe('last_administrator');
  });

  it('frees the Deleted email for registration as a new identity', async () => {
    const app = getApp().app;
    await createAdmin(getApp().db);
    const first = await register(app);
    const token = await tokenFor(app, 'admin@example.com');

    expect(
      (await api(app).delete(`${USERS_URL}/${first.id}`, { headers: auth(token) }))
        .statusCode,
    ).toBe(204);

    const again = await register(app, { name: 'Ada Again', email: 'ada@example.com' });

    expect(again.id).not.toBe(first.id);
    expect((await me(app, again.accessToken)).email).toBe('ada@example.com');

    const duplicate = await api(app).post('/api/v1/auth/register', {
      payload: { name: 'Ada Third', email: 'ada@example.com', password: PASSWORD },
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().code).toBe('conflict');
  });
});
