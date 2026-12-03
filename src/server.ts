import 'dotenv/config';

import { loadConfig } from './config/index.js';
import { startTracing } from './observability/tracing.js';

async function main(): Promise<void> {
  const config = loadConfig();

  // Start tracing before importing the app so auto-instrumentation can patch
  // Fastify, pg, and undici while those modules load.
  const tracing = startTracing(config);
  const { buildApp } = await import('./app.js');
  const app = await buildApp({ config });

  // Migrate and seed before accepting traffic. `buildApp()` deliberately does
  // not do this, so tests and other embedders keep control of their schema.
  if (config.startupMigrationsEnabled) {
    try {
      // Imported after tracing starts so pg is auto-instrumented on load.
      const { runStartupTasks } = await import('./db/startup.js');
      const seed = await runStartupTasks(app.db, config, (message, fields) => {
        app.log.info(fields ?? {}, message);
      });
      app.log.info(seed, 'startup migrations and seed complete');
    } catch (error) {
      app.log.error({ err: error }, 'startup migrations and seed failed');
      try {
        await app.close();
      } catch (closeError) {
        app.log.error({ err: closeError }, 'failed to close the app after startup failure');
      }
      await tracing?.shutdown();
      throw error;
    }
  } else {
    app.log.info('startup migrations and seed disabled');
  }

  const shutdown = (signal: NodeJS.Signals): void => {
    app.log.info({ signal }, 'shutting down');
    void (async () => {
      try {
        await app.close();
        await tracing?.shutdown();
        process.exit(0);
      } catch (error) {
        app.log.error({ err: error }, 'shutdown failed');
        process.exit(1);
      }
    })();
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  await app.listen({ host: config.host, port: config.port });
  app.log.info(
    { address: `http://${config.host}:${config.port}${config.apiPrefix}` },
    'server listening',
  );
}

await main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
