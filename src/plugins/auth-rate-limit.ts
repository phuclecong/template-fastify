import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';

import { ERROR_CODES, ProblemDetailError } from '../lib/errors.js';
import { SlidingWindowRateLimiter } from '../lib/rate-limit.js';

export const TOO_MANY_REQUESTS_DETAIL = 'Too many requests.';

/**
 * Per-IP, per-endpoint rate limiting for the auth brute-force surface.
 *
 * The limiter is in-memory and therefore per-process (resetting on restart),
 * matching the reference. Routes opt in with `preHandler: app.authRateLimit`;
 * the key includes the full request path so each endpoint has its own budget.
 */
export const authRateLimitPlugin: FastifyPluginAsync = fp(
  async (app) => {
    const limiter = new SlidingWindowRateLimiter(
      app.config.authRateLimitMaxAttempts,
      app.config.authRateLimitWindowSeconds,
    );
    app.decorate('authRateLimiter', limiter);

    app.decorate('authRateLimit', async (request: FastifyRequest) => {
      const ip = request.ip.length > 0 ? request.ip : 'unknown';
      const path = request.url.split('?')[0] ?? request.url;
      if (!limiter.allow(`${path}:${ip}`)) {
        app.metrics?.recordRateLimitRejection(path);
        throw new ProblemDetailError(429, ERROR_CODES.tooManyRequests, TOO_MANY_REQUESTS_DETAIL);
      }
    });
  },
  { name: 'auth-rate-limit' },
);
