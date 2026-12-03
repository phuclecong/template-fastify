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
