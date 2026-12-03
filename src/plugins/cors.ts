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
      // Starlette advertises QUERY alongside the standard methods; matching the
      // reference keeps the preflight metadata equivalent.
      methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS', 'QUERY'],
      // Omitted on purpose: @fastify/cors then reflects the requested headers,
      // as Starlette's wildcard allow-list does. Authorization, Content-Type,
      // and X-Request-Id are all permitted when the browser asks for them.
      exposedHeaders: ['X-Request-Id', 'X-Total-Count', 'Content-Disposition'],
      maxAge: 600,
    });
  },
  { name: 'cors' },
);
