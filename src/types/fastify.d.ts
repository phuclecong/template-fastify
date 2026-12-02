import type { Config } from '../config/index.js';
import type { DbClient } from '../db/client.js';

declare module 'fastify' {
  interface FastifyInstance {
    config: Config;
    db: DbClient;
  }
}
