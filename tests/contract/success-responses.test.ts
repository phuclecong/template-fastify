import type { AddressInfo } from 'node:net';

import { describe, expect, it } from 'vitest';

import type { AppInstance } from '../../src/app.js';
import { MEMBER_ROLE_ID } from '../../src/db/schema/index.js';
import {
  type GoogleIdentity,
  type GoogleTokenVerifier,
  InvalidGoogleTokenError,
} from '../../src/lib/google-verifier.js';
import { CONNECTED_COMMENT } from '../../src/modules/events/bus.js';
import { adminToken, auth, PASSWORD } from '../support/auth.js';
import { type TestAppContext, useTestApp } from '../support/app.js';
import {
  assertContractSuccess,
  contractOperations,
  type ContractOperationId,
} from '../support/contract.js';
import { recordingMailer, tokenFromResetLink } from '../support/mailer.js';
import { api } from '../support/request.js';

const API = '/api/v1';

interface AuthBody {
  accessToken: string;
  refreshToken: string;
  user: { id: string };
}

async function register(app: AppInstance, email = 'ada@example.com'): Promise<AuthBody> {
  const response = await api(app).post(`${API}/auth/register`, {
    payload: { name: 'Ada Lovelace', email, password: PASSWORD },
  });
  expect(response.statusCode).toBe(201);
  return response.json() as AuthBody;
}

async function createTask(
  app: AppInstance,
  token: string,
  title = 'Contract task',
  assigneeId?: string,
): Promise<string> {
  const response = await api(app).post(`${API}/tasks`, {
    payload: assigneeId === undefined ? { title } : { title, assigneeId },
    headers: auth(token),
  });
  expect(response.statusCode).toBe(201);
  return response.json().id as string;
}

async function createRole(
  app: AppInstance,
  token: string,
  title = 'Contract role',
): Promise<string> {
  const response = await api(app).post(`${API}/roles`, {
    payload: { title },
    headers: auth(token),
  });
  expect(response.statusCode).toBe(201);
  return response.json().id as string;
}

class StubVerifier implements GoogleTokenVerifier {
  async verify(idToken: string): Promise<GoogleIdentity> {
    if (idToken !== 'valid-google-token') {
      throw new InvalidGoogleTokenError();
    }
    return { subject: 'google-sub-1', email: 'grace@example.com', name: 'Grace Google' };
  }
}

interface SuccessCase {
  operationId: ContractOperationId;
  run: (context: TestAppContext) => Promise<void>;
}

/**
 * One case per frozen-contract operation, each driving the real HTTP boundary
 * and validating the declared success response. The coverage test below fails
 * if the contract gains an operation without a case (or vice versa).
 */
const SUCCESS_CASES: SuccessCase[] = [
  {
    operationId: 'register',
    run: async ({ app }) => {
      const response = await api(app).post(`${API}/auth/register`, {
        payload: { name: 'Ada Lovelace', email: 'ada@example.com', password: PASSWORD },
      });
      await assertContractSuccess('register', response);
    },
  },
  {
    operationId: 'login',
    run: async ({ app }) => {
      await register(app);
      const response = await api(app).post(`${API}/auth/login`, {
        payload: { email: 'ada@example.com', password: PASSWORD },
      });
      await assertContractSuccess('login', response);
    },
  },
  {
    operationId: 'googleLogin',
    run: async ({ app }) => {
      app.googleVerifier = new StubVerifier();
      const response = await api(app).post(`${API}/auth/google`, {
        payload: { idToken: 'valid-google-token' },
      });
      await assertContractSuccess('googleLogin', response);
    },
  },
  {
    operationId: 'refresh',
    run: async ({ app }) => {
      const session = await register(app);
      const response = await api(app).post(`${API}/auth/refresh`, {
        payload: { refreshToken: session.refreshToken },
      });
      await assertContractSuccess('refresh', response);
    },
  },
  {
    operationId: 'logout',
    run: async ({ app }) => {
      const session = await register(app);
      const response = await api(app).post(`${API}/auth/logout`, {
        headers: auth(session.accessToken),
      });
      await assertContractSuccess('logout', response);
    },
  },
  {
    operationId: 'forgotPassword',
    run: async ({ app }) => {
      const response = await api(app).post(`${API}/auth/forgot-password`, {
        payload: { email: 'nobody@example.com' },
      });
      await assertContractSuccess('forgotPassword', response);
    },
  },
  {
    operationId: 'resetPassword',
    run: async ({ app }) => {
      await register(app);
      const mailer = recordingMailer(app);
      await api(app).post(`${API}/auth/forgot-password`, {
        payload: { email: 'ada@example.com' },
      });
      const token = tokenFromResetLink(mailer.sent[0]?.resetLink ?? '');

      const response = await api(app).post(`${API}/auth/reset-password`, {
        payload: { token, newPassword: 'brand new secret phrase' },
      });
      await assertContractSuccess('resetPassword', response);
    },
  },
  {
    operationId: 'streamEvents',
    run: async ({ app }) => {
      const session = await register(app);
      if (!app.server.listening) {
        await app.listen({ host: '127.0.0.1', port: 0 });
      }
      const address = app.server.address();
      if (address === null || typeof address === 'string') {
        throw new Error('Expected the test server to listen on an IP address');
      }
      const { port } = address as AddressInfo;
      const controller = new AbortController();
      const response = await fetch(
        `http://127.0.0.1:${String(port)}${API}/events?channel=resources%2Ftasks&access_token=${encodeURIComponent(session.accessToken)}`,
        { signal: controller.signal },
      );

      try {
        expect(response.status).toBe(200);
        const reader = response.body?.getReader();
        if (reader === undefined) {
          throw new Error('Expected a streaming response body');
        }
        const first = await reader.read();
        expect(first.done).toBe(false);
        const frame = Buffer.from(first.value ?? new Uint8Array()).toString('utf8');
        expect(frame).toBe(CONNECTED_COMMENT);

        await assertContractSuccess('streamEvents', {
          statusCode: response.status,
          body: frame,
          headers: Object.fromEntries(response.headers.entries()),
        });
        await reader.cancel().catch(() => undefined);
      } finally {
        controller.abort();
      }
    },
  },
  {
    operationId: 'listUsers',
    run: async ({ app }) => {
      const session = await register(app);
      const response = await api(app).get(`${API}/users`, { headers: auth(session.accessToken) });
      await assertContractSuccess('listUsers', response);
    },
  },
  {
    operationId: 'getCurrentUser',
    run: async ({ app }) => {
      const session = await register(app);
      const response = await api(app).get(`${API}/users/me`, {
        headers: auth(session.accessToken),
      });
      await assertContractSuccess('getCurrentUser', response);
    },
  },
  {
    operationId: 'updateCurrentUser',
    run: async ({ app }) => {
      const session = await register(app);
      const response = await api(app).patch(`${API}/users/me`, {
        headers: auth(session.accessToken),
        payload: { name: 'Ada Byron' },
      });
      await assertContractSuccess('updateCurrentUser', response);
    },
  },
  {
    operationId: 'updateUserRoles',
    run: async ({ app, db }) => {
      const admin = await adminToken(app, db);
      const member = await register(app);
      const response = await api(app).put(`${API}/users/${member.user.id}/roles`, {
        headers: auth(admin),
        payload: { roleIds: [MEMBER_ROLE_ID] },
      });
      await assertContractSuccess('updateUserRoles', response);
    },
  },
  {
    operationId: 'deleteUser',
    run: async ({ app, db }) => {
      const admin = await adminToken(app, db);
      const member = await register(app);
      const response = await api(app).delete(`${API}/users/${member.user.id}`, {
        headers: auth(admin),
      });
      await assertContractSuccess('deleteUser', response);
    },
  },
  {
    operationId: 'listTasks',
    run: async ({ app }) => {
      const session = await register(app);
      const response = await api(app).get(`${API}/tasks`, {
        headers: auth(session.accessToken),
      });
      await assertContractSuccess('listTasks', response);
    },
  },
  {
    operationId: 'createTask',
    run: async ({ app }) => {
      const session = await register(app);
      const response = await api(app).post(`${API}/tasks`, {
        headers: auth(session.accessToken),
        payload: { title: 'Contract task' },
      });
      await assertContractSuccess('createTask', response);
    },
  },
  {
    operationId: 'bulkUpdateTasks',
    run: async ({ app }) => {
      const session = await register(app);
      const taskId = await createTask(app, session.accessToken);
      const response = await api(app).patch(`${API}/tasks/bulk`, {
        headers: auth(session.accessToken),
        payload: { ids: [taskId], status: 'in-progress' },
      });
      await assertContractSuccess('bulkUpdateTasks', response);
    },
  },
  {
    operationId: 'importTasks',
    run: async ({ app, db }) => {
      const admin = await adminToken(app, db);
      const response = await api(app).post(`${API}/tasks/import`, {
        headers: auth(admin),
        payload: { dryRun: true, rows: [{ line: 1, title: 'Imported task' }] },
      });
      await assertContractSuccess('importTasks', response);
    },
  },
  {
    operationId: 'exportTasks',
    run: async ({ app }) => {
      const session = await register(app);
      const response = await api(app).get(`${API}/tasks/export`, {
        headers: auth(session.accessToken),
      });
      await assertContractSuccess('exportTasks', response);
    },
  },
  {
    operationId: 'getTask',
    run: async ({ app }) => {
      const session = await register(app);
      const taskId = await createTask(app, session.accessToken);
      const response = await api(app).get(`${API}/tasks/${taskId}`, {
        headers: auth(session.accessToken),
      });
      await assertContractSuccess('getTask', response);
    },
  },
  {
    operationId: 'updateTask',
    run: async ({ app }) => {
      const session = await register(app);
      const taskId = await createTask(app, session.accessToken, 'Contract task', session.user.id);
      const response = await api(app).patch(`${API}/tasks/${taskId}`, {
        headers: auth(session.accessToken),
        payload: { title: 'Updated task' },
      });
      await assertContractSuccess('updateTask', response);
    },
  },
  {
    operationId: 'deleteTask',
    run: async ({ app }) => {
      const session = await register(app);
      const taskId = await createTask(app, session.accessToken, 'Contract task', session.user.id);
      const response = await api(app).delete(`${API}/tasks/${taskId}`, {
        headers: auth(session.accessToken),
      });
      await assertContractSuccess('deleteTask', response);
    },
  },
  {
    operationId: 'listRoles',
    run: async ({ app }) => {
      const session = await register(app);
      const response = await api(app).get(`${API}/roles`, {
        headers: auth(session.accessToken),
      });
      await assertContractSuccess('listRoles', response);
    },
  },
  {
    operationId: 'createRole',
    run: async ({ app, db }) => {
      const admin = await adminToken(app, db);
      const response = await api(app).post(`${API}/roles`, {
        headers: auth(admin),
        payload: { title: 'Contract role' },
      });
      await assertContractSuccess('createRole', response);
    },
  },
  {
    operationId: 'bulkUpdateRoles',
    run: async ({ app, db }) => {
      const admin = await adminToken(app, db);
      const roleId = await createRole(app, admin);
      const response = await api(app).patch(`${API}/roles/bulk`, {
        headers: auth(admin),
        payload: { ids: [roleId], status: 'inactive' },
      });
      await assertContractSuccess('bulkUpdateRoles', response);
    },
  },
  {
    operationId: 'bulkDeleteRoles',
    run: async ({ app, db }) => {
      const admin = await adminToken(app, db);
      const roleId = await createRole(app, admin);
      const response = await api(app).post(`${API}/roles/bulk-delete`, {
        headers: auth(admin),
        payload: { ids: [roleId] },
      });
      await assertContractSuccess('bulkDeleteRoles', response);
    },
  },
  {
    operationId: 'getRole',
    run: async ({ app }) => {
      const session = await register(app);
      const response = await api(app).get(`${API}/roles/rol_member`, {
        headers: auth(session.accessToken),
      });
      await assertContractSuccess('getRole', response);
    },
  },
  {
    operationId: 'updateRole',
    run: async ({ app, db }) => {
      const admin = await adminToken(app, db);
      const roleId = await createRole(app, admin);
      const response = await api(app).patch(`${API}/roles/${roleId}`, {
        headers: auth(admin),
        payload: { description: 'Updated description' },
      });
      await assertContractSuccess('updateRole', response);
    },
  },
  {
    operationId: 'deleteRole',
    run: async ({ app, db }) => {
      const admin = await adminToken(app, db);
      const roleId = await createRole(app, admin);
      const response = await api(app).delete(`${API}/roles/${roleId}`, {
        headers: auth(admin),
      });
      await assertContractSuccess('deleteRole', response);
    },
  },
  {
    operationId: 'getDashboardSummary',
    run: async ({ app }) => {
      const session = await register(app);
      const response = await api(app).get(`${API}/dashboard/summary`, {
        headers: auth(session.accessToken),
      });
      await assertContractSuccess('getDashboardSummary', response);
    },
  },
  {
    operationId: 'updatePassword',
    run: async ({ app }) => {
      const session = await register(app);
      const response = await api(app).put(`${API}/password`, {
        headers: auth(session.accessToken),
        payload: { currentPassword: PASSWORD, newPassword: 'a different secret phrase' },
      });
      await assertContractSuccess('updatePassword', response);
    },
  },
];

describe('contract success response conformance', () => {
  const getApp = useTestApp({ seedRoles: true });

  it('covers exactly the 30 frozen-contract operations', async () => {
    const operations = await contractOperations();
    const contractIds = operations.map((operation) => operation.operationId).sort();
    const caseIds = SUCCESS_CASES.map((testCase) => testCase.operationId).sort();

    expect(contractIds).toHaveLength(30);
    expect(caseIds).toEqual(contractIds);
  });

  it.each(SUCCESS_CASES)('$operationId returns its declared success response', async ({ run }) => {
    await run(getApp());
  });
});
