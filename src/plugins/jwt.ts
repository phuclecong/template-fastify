import jwt from '@fastify/jwt';
import type { FastifyPluginCallback, FastifyPluginOptions } from 'fastify';
import fp from 'fastify-plugin';

interface JwtPluginOptions extends FastifyPluginOptions {
  secret: string;
  sign: { algorithm: string };
  verify: { algorithms: string[] };
}

// @fastify/jwt's callback signature predates the current Fastify generics; the
// runtime plugin is compatible.
const jwtCallback = jwt as unknown as FastifyPluginCallback<JwtPluginOptions>;

/**
 * Access tokens are JWTs carrying the session id (ADR-0002). Registering the
 * plugin now means later tickets only add route decorators and guards.
 */
export const jwtPlugin = fp(
  async (app) => {
    await app.register(jwtCallback, {
      secret: app.config.jwtSecret,
      sign: { algorithm: app.config.jwtAlgorithm },
      verify: { algorithms: [app.config.jwtAlgorithm] },
    });
  },
  { name: 'jwt' },
);
