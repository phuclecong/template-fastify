import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import type { AppInstance } from '../../src/app.js';
import {
  CONNECTED_COMMENT,
  encodeLiveEvent,
  eventStream,
  KEEPALIVE_COMMENT,
  liveEventBus,
  MAX_QUEUE_SIZE,
  publishTaskEvent,
  TASKS_CHANNEL,
  type LiveEvent,
  type LiveEventQueue,
} from '../../src/modules/events/bus.js';
import { auth, createAdmin, PASSWORD } from '../support/auth.js';
import { useTestApp } from '../support/app.js';
import { contractOperation } from '../support/contract.js';
import { api } from '../support/request.js';

const EVENTS_URL = '/api/v1/events';
const CHANNEL = 'resources%2Ftasks';

interface RegisteredUser {
  token: string;
  userId: string;
}

/** Register a Member over HTTP and return its access token and id. */
async function registerUser(
  app: AppInstance,
  overrides: Partial<{ email: string; name: string }> = {},
): Promise<RegisteredUser> {
  const response = await api(app).post('/api/v1/auth/register', {
    payload: {
      name: overrides.name ?? 'Ada Lovelace',
      email: overrides.email ?? 'ada@example.com',
      password: PASSWORD,
    },
  });
  expect(response.statusCode).toBe(201);
  const body = response.json();
  return { token: body.accessToken, userId: body.user.id };
}

async function createTask(app: AppInstance, token: string, assigneeId: string): Promise<string> {
  const response = await api(app).post('/api/v1/tasks', {
    headers: auth(token),
    payload: { title: 'Live task', assigneeId },
  });
  expect(response.statusCode).toBe(201);
  return response.json().id as string;
}

/** Read one SSE chunk, failing the test instead of hanging forever. */
async function readChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs = 2_000,
): Promise<string> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const result = await Promise.race([
      reader.read(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('timed out waiting for an SSE frame')),
          timeoutMs,
        );
      }),
    ]);
    if (result.done) {
      throw new Error('SSE stream ended before the expected frame');
    }
    return Buffer.from(result.value).toString('utf8');
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/** Extract an SSE frame's text; a completed generator has no frame. */
function frameText(result: IteratorResult<Buffer, void>): string {
  if (result.done) {
    throw new Error('Expected an SSE frame but the stream completed');
  }
  return result.value.toString('utf8');
}

/** Ensure the app is listening on a loopback port and return that port. */
async function listenPort(app: AppInstance): Promise<number> {
  if (!app.server.listening) {
    await app.listen({ host: '127.0.0.1', port: 0 });
  }
  const address = app.server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Expected the test server to listen on an IP address');
  }
  return (address as AddressInfo).port;
}

describe('GET /api/v1/events', () => {
  const getApp = useTestApp({ seedRoles: true });
  const subscriptions: Array<{ channel: string; queue: LiveEventQueue }> = [];

  /** Subscribe the test to a channel; every queue is unsubscribed after the case. */
  function subscribe(channel = TASKS_CHANNEL): LiveEventQueue {
    const queue = liveEventBus.subscribe(channel);
    subscriptions.push({ channel, queue });
    return queue;
  }

  afterEach(() => {
    for (const subscription of subscriptions.splice(0)) {
      liveEventBus.unsubscribe(subscription.channel, subscription.queue);
    }
  });

  it('requires access_token and rejects an invalid token with 401', async () => {
    const app = getApp().app;

    const missing = await api(app).get(`${EVENTS_URL}?channel=${CHANNEL}`);
    expect(missing.statusCode).toBe(401);
    expect(missing.json().code).toBe('unauthorized');

    const invalid = await api(app).get(`${EVENTS_URL}?channel=${CHANNEL}&access_token=not-a-jwt`);
    expect(invalid.statusCode).toBe(401);
    expect(invalid.json().code).toBe('unauthorized');
  });

  it('authenticates before validating the channel', async () => {
    const app = getApp().app;

    const response = await api(app).get(`${EVENTS_URL}?channel=resources%2Fusers`);

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('unauthorized');
  });

  it('rejects an unknown channel with 422 validation_error', async () => {
    const { app } = getApp();
    const { token } = await registerUser(app);

    const response = await api(app).get(
      `${EVENTS_URL}?channel=resources%2Fusers&access_token=${encodeURIComponent(token)}`,
    );

    expect(response.statusCode).toBe(422);
    expect(response.json().code).toBe('validation_error');
  });

  it('rejects a missing channel with 422 when the token is valid', async () => {
    const { app } = getApp();
    const { token } = await registerUser(app);

    const response = await api(app).get(`${EVENTS_URL}?access_token=${encodeURIComponent(token)}`);

    expect(response.statusCode).toBe(422);
    expect(response.json().code).toBe('validation_error');
  });

  it('publishes created with the new task id after creation', async () => {
    const { app } = getApp();
    const { token, userId } = await registerUser(app);
    const queue = subscribe();

    const taskId = await createTask(app, token, userId);

    expect(queue.tryNext()).toMatchObject({
      channel: TASKS_CHANNEL,
      type: 'created',
      ids: [taskId],
    });
    expect(queue.tryNext()).toBeUndefined();
  });

  it('publishes updated with the task id after an update', async () => {
    const { app } = getApp();
    const { token, userId } = await registerUser(app);
    const taskId = await createTask(app, token, userId);
    const queue = subscribe();

    const response = await api(app).patch(`/api/v1/tasks/${taskId}`, {
      headers: auth(token),
      payload: { priority: 'high' },
    });

    expect(response.statusCode).toBe(200);
    expect(queue.tryNext()).toMatchObject({ type: 'updated', ids: [taskId] });
    expect(queue.tryNext()).toBeUndefined();
  });

  it('publishes deleted with the task id after a delete', async () => {
    const { app } = getApp();
    const { token, userId } = await registerUser(app);
    const taskId = await createTask(app, token, userId);
    const queue = subscribe();

    const response = await api(app).delete(`/api/v1/tasks/${taskId}`, {
      headers: auth(token),
    });

    expect(response.statusCode).toBe(204);
    expect(queue.tryNext()).toMatchObject({ type: 'deleted', ids: [taskId] });
    expect(queue.tryNext()).toBeUndefined();
  });

  it('publishes one updated event with every successfully updated bulk id', async () => {
    const { app } = getApp();
    const { token, userId } = await registerUser(app);
    const firstId = await createTask(app, token, userId);
    const secondId = await createTask(app, token, userId);
    const queue = subscribe();

    const response = await api(app).patch('/api/v1/tasks/bulk', {
      headers: auth(token),
      payload: { ids: [firstId, secondId], priority: 'high' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().updated).toBe(2);
    const event = queue.tryNext();
    expect(event?.type).toBe('updated');
    expect(new Set(event?.ids)).toEqual(new Set([firstId, secondId]));
    expect(queue.tryNext()).toBeUndefined();
  });

  it('publishes no event for an empty PATCH body', async () => {
    const { app } = getApp();
    const { token, userId } = await registerUser(app);
    const taskId = await createTask(app, token, userId);
    const queue = subscribe();

    const response = await api(app).patch(`/api/v1/tasks/${taskId}`, {
      headers: auth(token),
      payload: {},
    });

    expect(response.statusCode).toBe(200);
    expect(queue.tryNext()).toBeUndefined();
  });

  it('de-duplicates ids in first-seen order and suppresses an empty publish', () => {
    const queue = subscribe();

    publishTaskEvent('updated', []);
    publishTaskEvent('updated', ['b', 'a', 'b', 'b']);

    expect(queue.tryNext()).toMatchObject({ type: 'updated', ids: ['b', 'a'] });
    expect(queue.tryNext()).toBeUndefined();
  });

  it('drops the oldest queued event when a stalled subscriber is full', () => {
    const queue = subscribe();

    for (let index = 0; index < MAX_QUEUE_SIZE + 1; index += 1) {
      liveEventBus.publish({
        channel: TASKS_CHANNEL,
        type: 'updated',
        ids: [`task-${String(index)}`],
        date: new Date(),
      });
    }

    expect(queue.size).toBe(MAX_QUEUE_SIZE);
    expect(queue.tryNext()?.ids).toEqual(['task-1']);
  });

  it('publishes no event when a bulk update updates nothing', async () => {
    const { app } = getApp();
    const { token } = await registerUser(app);
    const queue = subscribe();

    const response = await api(app).patch('/api/v1/tasks/bulk', {
      headers: auth(token),
      payload: { ids: ['00000000-0000-0000-0000-000000000000'], priority: 'high' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().updated).toBe(0);
    expect(queue.tryNext()).toBeUndefined();
  });

  it('rejects the token of a Deleted user with 401', async () => {
    const { app, db } = getApp();
    const { token, userId } = await registerUser(app);
    await createAdmin(db);
    const login = await api(app).post('/api/v1/auth/login', {
      payload: { email: 'admin@example.com', password: PASSWORD },
    });
    expect(login.statusCode).toBe(200);
    const adminToken = login.json().accessToken as string;

    const deleted = await api(app).delete(`/api/v1/users/${userId}`, {
      headers: auth(adminToken),
    });
    expect(deleted.statusCode).toBe(204);

    const response = await api(app).get(
      `${EVENTS_URL}?channel=${CHANNEL}&access_token=${encodeURIComponent(token)}`,
    );

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('unauthorized');
  });

  it('emits the connected comment then the exact live frame', async () => {
    const event: LiveEvent = {
      channel: TASKS_CHANNEL,
      type: 'updated',
      ids: ['task-1', 'task-2'],
      date: new Date('2026-01-02T03:04:05Z'),
    };
    const stream = eventStream(TASKS_CHANNEL);
    try {
      const connected = await stream.next();
      expect(connected.done).toBe(false);
      expect(frameText(connected)).toBe(CONNECTED_COMMENT);

      liveEventBus.publish(event);
      const frame = await Promise.race([
        stream.next(),
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => reject(new Error('timed out waiting for a live frame')), 1_000);
        }),
      ]);
      expect(frame.done).toBe(false);
      const text = frameText(frame);
      expect(text).toBe(encodeLiveEvent(event).toString('utf8'));

      const [eventName, dataLine] = text.split('\n');
      expect(eventName).toBe('event: live');
      expect(JSON.parse((dataLine ?? '').replace(/^data: /, ''))).toEqual({
        channel: TASKS_CHANNEL,
        type: 'updated',
        payload: { ids: ['task-1', 'task-2'] },
        date: '2026-01-02T03:04:05+00:00',
      });
    } finally {
      await stream.return(undefined);
    }
  });

  it('emits a keepalive comment when no event arrives within the interval', async () => {
    const stream = eventStream(TASKS_CHANNEL, { keepaliveMs: 20 });
    try {
      const connected = await stream.next();
      expect(frameText(connected)).toBe(CONNECTED_COMMENT);

      const keepalive = await stream.next();
      expect(keepalive.done).toBe(false);
      expect(frameText(keepalive)).toBe(KEEPALIVE_COMMENT);
    } finally {
      await stream.return(undefined);
    }
  });

  it('streams text/event-stream over a real socket with no buffering and the contract frame shape', async () => {
    const app = getApp().app;
    const { token } = await registerUser(app);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('Expected the test server to listen on an IP address');
    }
    const { port } = address as AddressInfo;
    const controller = new AbortController();
    const response = await fetch(
      `http://127.0.0.1:${String(port)}${EVENTS_URL}?channel=${CHANNEL}&access_token=${encodeURIComponent(token)}`,
      { signal: controller.signal },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(response.headers.get('cache-control')).toBe('no-cache');
    expect(response.headers.get('x-accel-buffering')).toBe('no');

    const { operation } = await contractOperation('streamEvents');
    const ok = operation.responses?.['200'];
    const declared =
      ok !== undefined && !('$ref' in ok) ? ok.content?.['text/event-stream'] : undefined;
    expect(declared?.schema).toEqual({ type: 'string' });

    const reader = response.body?.getReader();
    if (reader === undefined) {
      throw new Error('Expected a streaming response body');
    }

    try {
      expect(await readChunk(reader)).toBe(CONNECTED_COMMENT);

      const event: LiveEvent = {
        channel: TASKS_CHANNEL,
        type: 'created',
        ids: ['task-over-the-wire'],
        date: new Date('2026-01-02T03:04:05Z'),
      };
      liveEventBus.publish(event);

      expect(await readChunk(reader)).toBe(encodeLiveEvent(event).toString('utf8'));
    } finally {
      controller.abort();
      await reader.cancel().catch(() => undefined);
    }
  });

  it('adds CORS headers to the hijacked stream for an allowed origin', async () => {
    const app = getApp().app;
    const { token } = await registerUser(app, { email: 'sse-cors@example.com' });
    const port = await listenPort(app);
    const controller = new AbortController();

    const response = await fetch(
      `http://127.0.0.1:${String(port)}${EVENTS_URL}?channel=${CHANNEL}&access_token=${encodeURIComponent(token)}`,
      { headers: { origin: 'http://localhost:5173' }, signal: controller.signal },
    );

    try {
      expect(response.status).toBe(200);
      // `reply.hijack()` bypasses @fastify/cors, so the stream route writes
      // these itself; EventSource from the Host is cross-origin.
      expect(response.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
      expect(response.headers.get('access-control-allow-credentials')).toBe('true');
      expect(response.headers.get('vary')).toContain('Origin');
    } finally {
      controller.abort();
      await response.body?.cancel().catch(() => undefined);
    }
  });

  it('does not echo an unconfigured origin on the stream', async () => {
    const app = getApp().app;
    const { token } = await registerUser(app, { email: 'sse-cors-evil@example.com' });
    const port = await listenPort(app);
    const controller = new AbortController();

    const response = await fetch(
      `http://127.0.0.1:${String(port)}${EVENTS_URL}?channel=${CHANNEL}&access_token=${encodeURIComponent(token)}`,
      { headers: { origin: 'http://evil.example.com' }, signal: controller.signal },
    );

    try {
      expect(response.status).toBe(200);
      expect(response.headers.get('access-control-allow-origin')).toBeNull();
    } finally {
      controller.abort();
      await response.body?.cancel().catch(() => undefined);
    }
  });
});
