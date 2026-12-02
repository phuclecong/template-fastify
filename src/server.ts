import 'dotenv/config';

import { buildApp } from './app.js';
import { loadConfig } from './config/index.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const app = await buildApp({ config });

  const shutdown = (signal: NodeJS.Signals): void => {
    app.log.info({ signal }, 'shutting down');
    void app.close().then(
      () => process.exit(0),
      (error: unknown) => {
        app.log.error({ err: error }, 'shutdown failed');
        process.exit(1);
      },
    );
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
