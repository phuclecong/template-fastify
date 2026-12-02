import cors from '@fastify/cors';
import fp from 'fastify-plugin';

/**
 * CORS is environment-driven: the Host and standalone Remotes are separate
 * browser origins in development.
 */
export const corsPlugin = fp(
  async (app) => {
    const origins = app.config.corsOrigins;
    await app.register(cors, {
      origin: origins.includes('*') ? true : origins,
      credentials: true,
      methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-Id'],
      exposedHeaders: ['X-Request-Id', 'X-Total-Count', 'Content-Disposition'],
      maxAge: 86_400,
    });
  },
  { name: 'cors' },
);
