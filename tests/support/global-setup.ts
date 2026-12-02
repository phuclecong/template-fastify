import { dropAllTestSchemas, ensureTestDatabase, testDatabaseUrl } from './database.js';

export default async function globalSetup(): Promise<() => Promise<void>> {
  await ensureTestDatabase();
  await dropAllTestSchemas();

  return async () => {
    await dropAllTestSchemas(testDatabaseUrl());
  };
}
