import rateLimit from '@fastify/rate-limit';
import fp from 'fastify-plugin';

/**
 * Auth endpoints opt in per route. `global: false` keeps unauthenticated
 * health/docs checks outside the brute-force surface.
 */
export const rateLimitPlugin = fp(
  async (app) => {
    await app.register(rateLimit, {
      global: false,
      max: app.config.authRateLimitMaxAttempts,
      timeWindow: app.config.authRateLimitWindowSeconds * 1000,
    });
  },
  { name: 'rate-limit' },
);
