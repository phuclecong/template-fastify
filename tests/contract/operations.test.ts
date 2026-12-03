import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { getRegisteredRoutes } from '../../src/app.js';
import { contractOperations } from '../support/contract.js';
import { useTestApp } from '../support/app.js';

const ALLOWLIST_PATH = fileURLToPath(new URL('./unimplemented-operations.json', import.meta.url));

function loadAllowlist(): { method: string; path: string }[] {
  const entries = JSON.parse(readFileSync(ALLOWLIST_PATH, 'utf8')) as string[];
  return entries.map((entry) => {
    const [method, path] = entry.split(' ');
    if (method === undefined || path === undefined) {
      throw new Error(`Malformed allowlist entry: ${entry}`);
    }
    return { method, path };
  });
}

/** Contract paths use `{id}`; Fastify's route table uses `:id`. */
function normalizeFastifyUrl(url: string): string {
  return url.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

function operationKey(method: string, path: string): string {
  return `${method.toLowerCase()} ${path}`;
}

describe('contract operation coverage', () => {
  const getApp = useTestApp();

  it('has an empty allowlist and exactly 30 contract operations', async () => {
    expect(loadAllowlist()).toEqual([]);
    expect(await contractOperations()).toHaveLength(30);
  });

  it('allowlists only real contract operations', async () => {
    const operations = await contractOperations();
    const contractKeys = new Set(
      operations.map((operation) => operationKey(operation.method, operation.path)),
    );
    const unknown = loadAllowlist().filter(
      (entry) => !contractKeys.has(operationKey(entry.method, entry.path)),
    );

    expect(unknown).toEqual([]);
  });

  it('implements or allowlists every one of the 30 contract operations', async () => {
    const app = getApp().app;
    await app.ready();

    const registered = new Set(
      getRegisteredRoutes(app).map((route) =>
        operationKey(route.method, normalizeFastifyUrl(route.url)),
      ),
    );
    const allowlisted = new Set(
      loadAllowlist().map((entry) => operationKey(entry.method, entry.path)),
    );

    const missing = (await contractOperations())
      .map((operation) => operationKey(operation.method, operation.path))
      .filter((key) => !registered.has(key) && !allowlisted.has(key));

    expect(missing).toEqual([]);
  });

  it('does not keep implemented operations in the allowlist', async () => {
    const app = getApp().app;
    await app.ready();

    const registered = new Set(
      getRegisteredRoutes(app).map((route) =>
        operationKey(route.method, normalizeFastifyUrl(route.url)),
      ),
    );
    const stale = loadAllowlist()
      .map((entry) => operationKey(entry.method, entry.path))
      .filter((key) => registered.has(key));

    expect(stale, `Remove implemented operations from the allowlist: ${stale.join(', ')}`).toEqual(
      [],
    );
  });

  it('registers implemented contract operations with the contract operationId', async () => {
    const app = getApp().app;
    await app.ready();

    const registered = new Map(
      getRegisteredRoutes(app).map((route) => [
        operationKey(route.method, normalizeFastifyUrl(route.url)),
        route.operationId,
      ]),
    );

    const mismatches = (await contractOperations())
      .filter((operation) => registered.has(operationKey(operation.method, operation.path)))
      .filter(
        (operation) =>
          registered.get(operationKey(operation.method, operation.path)) !== operation.operationId,
      )
      .map((operation) => ({
        expected: operation.operationId,
        actual: registered.get(operationKey(operation.method, operation.path)),
      }));

    expect(mismatches).toEqual([]);
  });
});
