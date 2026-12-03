import { randomUUID } from 'node:crypto';

import Cursor from 'pg-cursor';
import { describe, expect, it, vi } from 'vitest';

import type { AppInstance } from '../../src/app.js';
import type { DbClient } from '../../src/db/client.js';
import { tasks } from '../../src/db/schema/index.js';
import { liveEventBus, TASKS_CHANNEL } from '../../src/modules/events/bus.js';
import { adminToken, auth, createDeletedUser, PASSWORD } from '../support/auth.js';
import { contractOperation } from '../support/contract.js';
import { api } from '../support/request.js';
import { useTestApp } from '../support/app.js';

const EXPORT_URL = '/api/v1/tasks/export';
const HEADER = ['id', 'title', 'description', 'status', 'priority', 'assignee', 'dueDate'];

interface RegisteredUser {
  token: string;
  userId: string;
}

/** Register a Member over HTTP and return its token and id (mirrors the Python helper). */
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

function createTask(app: AppInstance, token: string, payload: Record<string, unknown>) {
  return api(app).post('/api/v1/tasks', { headers: auth(token), payload });
}

interface SeedTaskOptions {
  title: string;
  id?: string;
  description?: string | null;
  status?: 'todo' | 'in-progress' | 'done' | 'blocked';
  priority?: 'low' | 'medium' | 'high' | null;
  assigneeId?: string | null;
  dueDate?: Date | null;
  deletedAt?: Date | null;
}

/** Insert a Task directly; `done`/`blocked` and Deleted rows have no HTTP birth path. */
async function seedTask(db: DbClient, options: SeedTaskOptions): Promise<string> {
  const id = options.id ?? randomUUID();
  const now = new Date();
  await db.orm.insert(tasks).values({
    id,
    title: options.title,
    description: options.description ?? null,
    status: options.status ?? 'todo',
    priority: options.priority ?? null,
    assigneeId: options.assigneeId ?? null,
    dueDate: options.dueDate ?? null,
    previousStatus: null,
    createdAt: now,
    updatedAt: now,
    deletedAt: options.deletedAt ?? null,
  });
  return id;
}

/** Parse RFC 4180 CSV, preserving quoted newlines (mirrors Python `csv.reader`). */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (quoted) {
      if (char === '"') {
        if (text.charAt(index + 1) === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\r' && text.charAt(index + 1) === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      index += 1;
    } else {
      field += char;
    }
  }

  // A trailing CRLF leaves the buffers empty, so only emit a partial final row.
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/** Map each data row onto the exported header, like the Python `_records` helper. */
function csvRecords(body: string): Array<Record<string, string>> {
  const rows = parseCsv(body);
  const header = rows[0] ?? [];
  return rows
    .slice(1)
    .map((row) => Object.fromEntries(header.map((name, index) => [name, row[index] ?? ''])));
}

function csvTitles(body: string): string[] {
  return csvRecords(body).map((record) => record.title ?? '');
}

describe('GET /api/v1/tasks/export', () => {
  const getApp = useTestApp({ seedRoles: true });

  it('returns 401 unauthorized without a token', async () => {
    const response = await api(getApp().app).get(EXPORT_URL);

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('unauthorized');
  });

  it('lets a member export an empty view as a header-only CSV download', async () => {
    const app = getApp().app;
    const { token } = await registerUser(app);

    const response = await api(app).get(EXPORT_URL, { headers: auth(token) });

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('id,title,description,status,priority,assignee,dueDate\r\n');
    expect(response.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(response.headers['content-disposition']).toBe('attachment; filename="tasks.csv"');
    expect(response.headers['x-total-count']).toBeUndefined();
  });

  it('lets an administrator export an empty view', async () => {
    const { app, db } = getApp();
    const token = await adminToken(app, db);

    const response = await api(app).get(EXPORT_URL, { headers: auth(token) });

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('id,title,description,status,priority,assignee,dueDate\r\n');
  });

  it('exports the shared header and column values', async () => {
    const app = getApp().app;
    const { token, userId } = await registerUser(app);
    const created = await createTask(app, token, {
      title: 'Full',
      description: 'Body',
      priority: 'high',
      assigneeId: userId,
      dueDate: '2026-06-15T12:00:00Z',
    });
    expect(created.statusCode).toBe(201);

    const response = await api(app).get(EXPORT_URL, { headers: auth(token) });
    const rows = parseCsv(response.body);

    expect(rows[0]).toEqual(HEADER);
    expect(rows[1]).toEqual([
      created.json().id,
      'Full',
      'Body',
      'todo',
      'high',
      'ada@example.com',
      '2026-06-15T12:00:00Z',
    ]);
    expect(rows.every((row) => row.length === 7)).toBe(true);
  });

  it('blanks unassigned and Deleted assignees without leaking the deleted email', async () => {
    const { app, db } = getApp();
    const { token } = await registerUser(app);
    await createTask(app, token, { title: 'Unassigned' });
    const deletedId = await createDeletedUser(db, {
      email: 'gone@example.com',
      id: 'user-deleted',
    });
    await seedTask(db, { title: 'Deleted', assigneeId: deletedId });

    const response = await api(app).get(EXPORT_URL, { headers: auth(token) });
    const records = Object.fromEntries(
      csvRecords(response.body).map((record) => [record.title, record]),
    );

    expect(records.Unassigned?.assignee).toBe('');
    expect(records.Deleted?.assignee).toBe('');
    expect(response.body).not.toContain('gone@example.com');
  });

  it('blanks null optional fields and normalizes due dates to UTC', async () => {
    const app = getApp().app;
    const { token } = await registerUser(app);
    await createTask(app, token, { title: 'Nulls' });
    await createTask(app, token, { title: 'Dated', dueDate: '2026-06-15T12:00:00+02:00' });

    const response = await api(app).get(EXPORT_URL, { headers: auth(token) });
    const records = Object.fromEntries(
      csvRecords(response.body).map((record) => [record.title, record]),
    );

    expect(records.Nulls?.description).toBe('');
    expect(records.Nulls?.priority).toBe('');
    expect(records.Nulls?.assignee).toBe('');
    expect(records.Nulls?.dueDate).toBe('');
    expect(records.Dated?.dueDate).toBe('2026-06-15T10:00:00Z');
  });

  it('returns every matching task and excludes Deleted tasks', async () => {
    const { app, db } = getApp();
    const { token } = await registerUser(app);
    for (let index = 0; index < 15; index += 1) {
      await seedTask(db, { title: `Task ${String(index).padStart(2, '0')}` });
    }
    await seedTask(db, { title: 'Gone', deletedAt: new Date() });

    const response = await api(app).get(EXPORT_URL, { headers: auth(token) });

    expect(response.statusCode).toBe(200);
    expect(csvRecords(response.body)).toHaveLength(15);
    expect(csvTitles(response.body)).not.toContain('Gone');
  });

  it('filters q case-insensitively on the title only', async () => {
    const { app, db } = getApp();
    const { token } = await registerUser(app);
    for (const title of ['Ship feature', 'Ship tests', 'Write tests']) {
      await seedTask(db, { title });
    }

    const response = await api(app).get(`${EXPORT_URL}?q=ship`, {
      headers: auth(token),
    });

    expect(response.statusCode).toBe(200);
    expect(csvTitles(response.body)).toEqual(['Ship feature', 'Ship tests']);
  });

  it('filters by repeated status with OR semantics', async () => {
    const { app, db } = getApp();
    const { token } = await registerUser(app);
    await seedTask(db, { title: 'Todo' });
    await seedTask(db, { title: 'Doing', status: 'in-progress' });
    await seedTask(db, { title: 'Blocked', status: 'blocked' });

    const response = await api(app).get(`${EXPORT_URL}?status=todo&status=in-progress`, {
      headers: auth(token),
    });

    expect(response.statusCode).toBe(200);
    expect(new Set(csvTitles(response.body))).toEqual(new Set(['Todo', 'Doing']));
  });

  it('filters by repeated priority with OR semantics', async () => {
    const { app, db } = getApp();
    const { token } = await registerUser(app);
    await seedTask(db, { title: 'High', priority: 'high' });
    await seedTask(db, { title: 'Low', priority: 'low' });
    await seedTask(db, { title: 'Medium', priority: 'medium' });

    const response = await api(app).get(`${EXPORT_URL}?priority=high&priority=medium`, {
      headers: auth(token),
    });

    expect(response.statusCode).toBe(200);
    expect(csvTitles(response.body)).toEqual(['High', 'Medium']);
  });

  it('filters by repeated assignees combined with unassigned', async () => {
    const { app, db } = getApp();
    const { token, userId: creatorId } = await registerUser(app);
    const { userId: assigneeId } = await registerUser(app, {
      email: 'assignee@example.com',
      name: 'Assignee',
    });
    await seedTask(db, { title: 'Assigned', assigneeId });
    await seedTask(db, { title: 'Mine', assigneeId: creatorId });
    await seedTask(db, { title: 'Free' });

    const response = await api(app).get(
      `${EXPORT_URL}?assigneeId=${assigneeId}&assigneeId=unassigned`,
      { headers: auth(token) },
    );

    expect(response.statusCode).toBe(200);
    expect(csvTitles(response.body)).toEqual(['Assigned', 'Free']);
  });

  it('filters by an inclusive due-date range', async () => {
    const { app, db } = getApp();
    const { token } = await registerUser(app);
    await seedTask(db, { title: 'Early', dueDate: new Date(Date.UTC(2026, 0, 1, 9)) });
    await seedTask(db, { title: 'Mid', dueDate: new Date(Date.UTC(2026, 5, 15, 12)) });
    await seedTask(db, { title: 'Late', dueDate: new Date(Date.UTC(2026, 11, 31, 23, 59)) });
    await seedTask(db, { title: 'No date' });

    const response = await api(app).get(
      `${EXPORT_URL}?dueDate_gte=2026-06-15T12:00:00%2B00:00&dueDate_lte=2026-12-31T23:59:00%2B00:00`,
      { headers: auth(token) },
    );

    expect(response.statusCode).toBe(200);
    expect(new Set(csvTitles(response.body))).toEqual(new Set(['Mid', 'Late']));
  });

  it('combines filters with AND', async () => {
    const { app, db } = getApp();
    const { token } = await registerUser(app);
    await seedTask(db, { title: 'Match A', status: 'in-progress', priority: 'high' });
    await seedTask(db, { title: 'Match B', status: 'in-progress', priority: 'high' });
    await seedTask(db, { title: 'Wrong status', priority: 'high' });
    await seedTask(db, { title: 'Wrong priority', status: 'in-progress', priority: 'low' });

    const response = await api(app).get(`${EXPORT_URL}?status=in-progress&priority=high`, {
      headers: auth(token),
    });

    expect(response.statusCode).toBe(200);
    expect(csvTitles(response.body)).toEqual(['Match A', 'Match B']);
  });

  it('sorts by title descending', async () => {
    const { app, db } = getApp();
    const { token } = await registerUser(app);
    for (const title of ['Beta', 'Alpha', 'Gamma']) {
      await seedTask(db, { title });
    }

    const response = await api(app).get(`${EXPORT_URL}?_sort=title&_order=desc`, {
      headers: auth(token),
    });

    expect(csvTitles(response.body)).toEqual(['Gamma', 'Beta', 'Alpha']);
  });

  it('sorts by status in declared order', async () => {
    const { app, db } = getApp();
    const { token } = await registerUser(app);
    for (const [title, status] of [
      ['Blocked', 'blocked'],
      ['Done', 'done'],
      ['In progress', 'in-progress'],
      ['Todo', 'todo'],
    ] as const) {
      await seedTask(db, { title, status });
    }

    const response = await api(app).get(`${EXPORT_URL}?_sort=status`, {
      headers: auth(token),
    });

    expect(csvRecords(response.body).map((record) => record.status)).toEqual([
      'todo',
      'in-progress',
      'done',
      'blocked',
    ]);
  });

  it('sorts by priority in declared order with null last', async () => {
    const { app, db } = getApp();
    const { token } = await registerUser(app);
    for (const [title, priority] of [
      ['High', 'high'],
      ['Low', 'low'],
      ['Medium', 'medium'],
      ['None', null],
    ] as const) {
      await seedTask(db, { title, priority });
    }

    const response = await api(app).get(`${EXPORT_URL}?_sort=priority`, {
      headers: auth(token),
    });

    expect(csvTitles(response.body)).toEqual(['Low', 'Medium', 'High', 'None']);
  });

  it('sorts due dates with nulls last in both directions', async () => {
    const { app, db } = getApp();
    const { token } = await registerUser(app);
    await seedTask(db, { title: 'Undated' });
    await seedTask(db, { title: 'Later', dueDate: new Date(Date.UTC(2026, 11, 31)) });
    await seedTask(db, { title: 'Earlier', dueDate: new Date(Date.UTC(2026, 0, 1)) });

    const ascending = await api(app).get(`${EXPORT_URL}?_sort=dueDate`, {
      headers: auth(token),
    });
    const descending = await api(app).get(`${EXPORT_URL}?_sort=dueDate&_order=desc`, {
      headers: auth(token),
    });

    expect(csvTitles(ascending.body)).toEqual(['Earlier', 'Later', 'Undated']);
    expect(csvTitles(descending.body)).toEqual(['Later', 'Earlier', 'Undated']);
  });

  it('ignores _start and _end and exports the whole filtered view', async () => {
    const { app, db } = getApp();
    const { token } = await registerUser(app);
    for (const title of ['A', 'B', 'C', 'D']) {
      await seedTask(db, { title });
    }

    const response = await api(app).get(`${EXPORT_URL}?_start=1&_end=2`, {
      headers: auth(token),
    });

    expect(response.statusCode).toBe(200);
    expect(csvTitles(response.body)).toEqual(['A', 'B', 'C', 'D']);
  });

  it('quotes commas, quotes, LF, and CR with RFC 4180 minimal quoting', async () => {
    const app = getApp().app;
    const { token } = await registerUser(app);
    await createTask(app, token, { title: 'Comma, title' });
    await createTask(app, token, { title: 'Quote " title' });
    await createTask(app, token, { title: 'Line\nbreak' });
    await createTask(app, token, { title: 'CR desc', description: 'cr\rhere' });

    const response = await api(app).get(EXPORT_URL, { headers: auth(token) });
    const text = response.body;

    expect(text).toContain('"Comma, title"');
    expect(text).toContain('"Quote "" title"');
    expect(text).toContain('"Line\nbreak"');
    expect(text).toContain('"cr\rhere"');

    const records = Object.fromEntries(csvRecords(text).map((record) => [record.title, record]));
    expect(records['Comma, title']?.title).toBe('Comma, title');
    expect(records['Quote " title']?.title).toBe('Quote " title');
    expect(records['Line\nbreak']?.title).toBe('Line\nbreak');
    expect(records['CR desc']?.description).toBe('cr\rhere');
  });

  it('is UTF-8 without a BOM and ends every record with CRLF', async () => {
    const app = getApp().app;
    const { token } = await registerUser(app);
    await createTask(app, token, { title: 'Café' });

    const response = await api(app).get(EXPORT_URL, { headers: auth(token) });
    const raw = response.rawPayload;

    expect(raw.subarray(0, 3)).not.toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    expect(raw.subarray(0, 9).toString('utf8')).toBe('id,title,');
    expect(raw.subarray(-2).toString('utf8')).toBe('\r\n');
    // Every line break is a CRLF; the title contains none.
    expect(raw.toString('utf8').replaceAll('\r\n', '')).not.toContain('\n');
    expect(raw.toString('utf8')).toContain('Café');
  });

  it('streams a body readable in full without a content-length', async () => {
    const app = getApp().app;
    const { token } = await registerUser(app);
    for (const title of ['Alpha', 'Beta']) {
      await createTask(app, token, { title });
    }

    const response = await api(app).get(EXPORT_URL, { headers: auth(token) });

    expect(response.statusCode).toBe(200);
    expect(response.headers['transfer-encoding']).toBe('chunked');
    expect(response.headers['content-length']).toBeUndefined();
    expect(response.body).toContain('Alpha');
    expect(response.body).toContain('Beta');
  });

  it('streams the whole filtered view (250 rows, 251 CRLFs)', async () => {
    const { app, db } = getApp();
    const { token } = await registerUser(app);
    const now = new Date();
    await db.orm.insert(tasks).values(
      Array.from({ length: 250 }, (_, index) => ({
        id: randomUUID(),
        title: `Task ${String(index).padStart(3, '0')}`,
        status: 'todo' as const,
        previousStatus: null,
        createdAt: now,
        updatedAt: now,
      })),
    );

    const response = await api(app).get(`${EXPORT_URL}?_sort=title`, {
      headers: auth(token),
    });
    const titles = csvTitles(response.body);

    expect(response.statusCode).toBe(200);
    expect(titles).toHaveLength(250);
    expect(titles[0]).toBe('Task 000');
    expect(titles.at(-1)).toBe('Task 249');
    expect(response.body.endsWith('\r\n')).toBe(true);
    expect(response.body.split('\r\n')).toHaveLength(252);
  });

  it('consumes rows in cursor batches instead of materializing the full view', async () => {
    const { app, db } = getApp();
    const { token } = await registerUser(app);
    const now = new Date();
    await db.orm.insert(tasks).values(
      Array.from({ length: 250 }, (_, index) => ({
        id: randomUUID(),
        title: `Batch ${String(index).padStart(3, '0')}`,
        status: 'todo' as const,
        previousStatus: null,
        createdAt: now,
        updatedAt: now,
      })),
    );

    // The export reads through pg-cursor, so a 250-row view takes several
    // round trips (batches of 100) rather than one array of every row.
    const readSpy = vi.spyOn(Cursor.prototype, 'read');
    try {
      const response = await api(app).get(`${EXPORT_URL}?_sort=title`, {
        headers: auth(token),
      });

      expect(response.statusCode).toBe(200);
      expect(csvTitles(response.body)).toHaveLength(250);
      expect(readSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
      for (const [batchSize] of readSpy.mock.calls) {
        expect(batchSize).toBeLessThanOrEqual(100);
      }
    } finally {
      readSpy.mockRestore();
    }
  });

  it('conforms to the contract response media type and headers', async () => {
    const app = getApp().app;
    const { token } = await registerUser(app);
    await createTask(app, token, { title: 'One' });

    const response = await api(app).get(EXPORT_URL, { headers: auth(token) });
    const { operation } = await contractOperation('exportTasks');
    const ok = operation.responses?.['200'];
    const declared =
      ok !== undefined && !('$ref' in ok) ? ok.content?.['text/csv']?.schema : undefined;

    expect(declared).toEqual({ type: 'string' });
    expect(typeof response.body).toBe('string');
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(response.headers['content-disposition']).toBe('attachment; filename="tasks.csv"');
    expect(response.headers['x-total-count']).toBeUndefined();
  });

  it.each([
    ['?_sort=bogus', 400],
    ['?assigneeId=00000000-0000-0000-0000-000000000000', 400],
    ['?status=bogus', 422],
    ['?priority=urgent', 422],
    ['?_order=sideways', 422],
    ['?dueDate_gte=2026-06-15', 422],
    ['?dueDate_lte=2026-06-15T12:00:00', 422],
  ])('mirrors list filter validation for %s', async (query, statusCode) => {
    const app = getApp().app;
    const { token } = await registerUser(app);

    const response = await api(app).get(`${EXPORT_URL}${query}`, {
      headers: auth(token),
    });

    expect(response.statusCode).toBe(statusCode);
    expect(response.json().code).toBe('validation_error');
  });

  it('rejects a Deleted assignee filter like the list', async () => {
    const { app, db } = getApp();
    const { token } = await registerUser(app);
    const deletedId = await createDeletedUser(db);

    const response = await api(app).get(`${EXPORT_URL}?assigneeId=${deletedId}`, {
      headers: auth(token),
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('validation_error');
  });

  it('exports a file whose header and values round-trip through the import column names', async () => {
    const { app, db } = getApp();
    const { token, userId } = await registerUser(app);
    await createTask(app, token, {
      title: 'Comma, "quote"',
      description: 'multi\nline',
      status: 'in-progress',
      priority: 'high',
      assigneeId: userId,
      dueDate: '2026-06-15T12:00:00Z',
    });
    const doneId = await seedTask(db, {
      title: 'Done task',
      description: 'done\r\nbody',
      status: 'done',
      priority: 'low',
      assigneeId: userId,
      dueDate: new Date(Date.UTC(2026, 6, 1, 9)),
    });
    const blockedId = await seedTask(db, {
      title: 'Blocked task',
      status: 'blocked',
      priority: 'medium',
      dueDate: new Date(Date.UTC(2026, 7, 1, 9)),
    });

    const response = await api(app).get(EXPORT_URL, { headers: auth(token) });
    const rows = parseCsv(response.body);
    const header = rows[0] ?? [];
    const data = rows.slice(1);

    expect(header).toEqual(HEADER);
    // Import rows are built by zipping the header with each row, preserving `dueDate`.
    interface ImportRow {
      line: number;
      id: string;
      title: string;
      description: string;
      status: string;
      priority: string;
      assignee: string;
      dueDate: string;
    }
    const importRows = data.map((values, index): ImportRow => {
      const cell = (name: string): string => values[header.indexOf(name)] ?? '';
      return {
        line: index + 2,
        id: cell('id'),
        title: cell('title'),
        description: cell('description'),
        status: cell('status'),
        priority: cell('priority'),
        assignee: cell('assignee'),
        dueDate: cell('dueDate'),
      };
    });
    const byTitle = Object.fromEntries(importRows.map((row) => [row.title, row]));

    expect(new Set(Object.keys(byTitle))).toEqual(
      new Set(['Comma, "quote"', 'Done task', 'Blocked task']),
    );
    expect(byTitle['Done task']?.id).toBe(doneId);
    expect(byTitle['Blocked task']?.id).toBe(blockedId);
    expect(byTitle['Done task']?.status).toBe('done');
    expect(byTitle['Blocked task']?.status).toBe('blocked');
    expect(byTitle['Comma, "quote"']?.description).toBe('multi\nline');
    expect(byTitle['Done task']?.description).toBe('done\r\nbody');
    expect(byTitle['Blocked task']?.assignee).toBe('');
    expect(byTitle['Done task']?.dueDate).toBe('2026-07-01T09:00:00Z');
  });

  it('round-trips export, edits, and import without transforming the columns', async () => {
    const { app, db } = getApp();
    const { token: memberToken, userId: memberId } = await registerUser(app);
    const admin = await adminToken(app, db);

    await createTask(app, memberToken, {
      title: 'Comma, "quote"',
      description: 'multi\nline',
      status: 'in-progress',
      priority: 'high',
      assigneeId: memberId,
      dueDate: '2026-06-15T12:00:00Z',
    });
    const doneId = await seedTask(db, {
      title: 'Done task',
      description: 'done\r\nbody',
      status: 'done',
      priority: 'low',
      assigneeId: memberId,
      dueDate: new Date(Date.UTC(2026, 6, 1, 9)),
    });
    const blockedId = await seedTask(db, {
      title: 'Blocked task',
      status: 'blocked',
      priority: 'medium',
      dueDate: new Date(Date.UTC(2026, 7, 1, 9)),
    });

    const exported = await api(app).get(EXPORT_URL, { headers: auth(memberToken) });
    expect(exported.statusCode).toBe(200);
    const rows = parseCsv(exported.body);
    const header = rows[0] ?? [];
    const data = rows.slice(1);
    expect(header).toEqual(HEADER);

    // Build raw import rows keyed by the CSV header so `dueDate` survives; a
    // schema round trip would rename it to `due_date` and the server would ignore it.
    const importRows = data.map((values, index) => {
      const row: Record<string, string | number> = { line: index + 2 };
      header.forEach((name, column) => {
        row[name] = values[column] ?? '';
      });
      return row;
    });
    const byTitle = Object.fromEntries(importRows.map((row) => [String(row.title), row])) as Record<
      string,
      Record<string, string | number>
    >;
    const originalIds = Object.fromEntries(
      importRows.map((row) => [String(row.title), row.id]),
    ) as Record<string, string>;
    expect(new Set(Object.keys(byTitle))).toEqual(
      new Set(['Comma, "quote"', 'Done task', 'Blocked task']),
    );

    // Edit values a client would naturally change before applying.
    const doneRow = byTitle['Done task'];
    const blockedRow = byTitle['Blocked task'];
    const commaRow = byTitle['Comma, "quote"'];
    if (doneRow === undefined || blockedRow === undefined || commaRow === undefined) {
      throw new Error('Expected all three exported tasks in the import rows');
    }
    doneRow.description = 'edited description';
    doneRow.dueDate = '2027-01-02T03:04:05Z';
    blockedRow.dueDate = '2027-02-03T04:05:06Z';
    commaRow.title = 'Renamed, "quoted"';

    const preview = await api(app).post('/api/v1/tasks/import', {
      headers: auth(admin),
      payload: { dryRun: true, rows: importRows },
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json().summary).toEqual({
      create: 0,
      update: importRows.length,
      invalid: 0,
    });

    const applied = await api(app).post('/api/v1/tasks/import', {
      headers: auth(admin),
      payload: { dryRun: false, rows: importRows },
    });
    expect(applied.statusCode).toBe(200);
    expect(applied.json().summary).toEqual({
      created: 0,
      updated: importRows.length,
      failed: 0,
    });

    // Re-exporting shows the edits while every other column and both non-todo
    // statuses survive (ids prove each row updated the same Task).
    const reExported = await api(app).get(EXPORT_URL, { headers: auth(memberToken) });
    expect(reExported.statusCode).toBe(200);
    const records = Object.fromEntries(
      csvRecords(reExported.body).map((record) => [record.title, record]),
    ) as Record<string, Record<string, string>>;

    expect(new Set(Object.keys(records))).toEqual(
      new Set(['Renamed, "quoted"', 'Done task', 'Blocked task']),
    );
    expect(records['Renamed, "quoted"']).toEqual({
      id: originalIds['Comma, "quote"'],
      title: 'Renamed, "quoted"',
      description: 'multi\nline',
      status: 'in-progress',
      priority: 'high',
      assignee: 'ada@example.com',
      dueDate: '2026-06-15T12:00:00Z',
    });
    expect(records['Done task']).toEqual({
      id: doneId,
      title: 'Done task',
      description: 'edited description',
      status: 'done',
      priority: 'low',
      assignee: 'ada@example.com',
      dueDate: '2027-01-02T03:04:05Z',
    });
    expect(records['Blocked task']).toEqual({
      id: blockedId,
      title: 'Blocked task',
      description: '',
      status: 'blocked',
      priority: 'medium',
      assignee: '',
      dueDate: '2027-02-03T04:05:06Z',
    });
  });

  it('publishes no events because export is read-only', async () => {
    const app = getApp().app;
    const { token } = await registerUser(app);
    await createTask(app, token, { title: 'Export me' });
    const queue = liveEventBus.subscribe(TASKS_CHANNEL);

    try {
      const response = await api(app).get(EXPORT_URL, { headers: auth(token) });

      expect(response.statusCode).toBe(200);
      expect(response.body).toContain('Export me');
      expect(queue.tryNext()).toBeUndefined();
    } finally {
      liveEventBus.unsubscribe(TASKS_CHANNEL, queue);
    }
  });
});
