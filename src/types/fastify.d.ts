import type { preHandlerHookHandler } from 'fastify';

import type { Config } from '../config/index.js';
import type { DbClient } from '../db/client.js';
import type { AccessTokenClaims } from '../lib/auth-tokens.js';
import type { GoogleTokenVerifier } from '../lib/google-verifier.js';
import type { Mailer } from '../lib/mailer.js';
import type { SlidingWindowRateLimiter } from '../lib/rate-limit.js';
import type { AppMetrics } from '../observability/metrics.js';
import type { UserRow } from '../lib/user-serializer.js';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Stable contract operationId, captured by the route-table hook. */
    operationId?: string;
  }

  interface FastifyInstance {
    config: Config;
    db: DbClient;
    /** Reset-token delivery adapter; tests install a recording double. */
    mailer: Mailer;
    /** Google ID-token verifier; tests install a stub double. */
    googleVerifier: GoogleTokenVerifier;
    /** Resolve the live bearer-token User or throw 401. */
    requireAuth: preHandlerHookHandler;
    /** `requireAuth` plus the Administrator System Role link, else 403. */
    requireAdmin: preHandlerHookHandler;
    /** Process-wide auth rate limiter (tests reset it between cases). */
    authRateLimiter: SlidingWindowRateLimiter;
    /** Per-IP, per-endpoint auth rate-limit guard. */
    authRateLimit: preHandlerHookHandler;
    /** Prometheus instrumentation; null when `METRICS_ENABLED` is off. */
    metrics: AppMetrics | null;
  }

  interface FastifyRequest {
    /** Set by the auth guards; null on anonymous routes. */
    authUser: UserRow | null;
    /** Verified access-token claims; null on anonymous routes. */
    authPayload: AccessTokenClaims | null;
  }
}
