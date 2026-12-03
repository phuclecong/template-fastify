import { Counter, Gauge, Histogram, Registry } from 'prom-client';

import type { DbClient } from '../db/client.js';
import { liveEventBus } from '../modules/events/bus.js';

const HTTP_LABEL_NAMES = ['method', 'route', 'status_code'] as const;

/** Latency buckets tuned for a small JSON API (5 ms to 10 s). */
const LATENCY_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

export interface HttpObservation {
  method: string;
  route: string;
  statusCode: number;
  durationSeconds: number;
}

/**
 * The process's Prometheus registry and metric handles.
 *
 * One instance per app (not the prom-client global registry) so tests can build
 * several apps without duplicate registration. Collection callbacks read live
 * state (pool counters, the SSE bus) at scrape time.
 */
export class AppMetrics {
  readonly registry: Registry;

  private readonly httpRequestDuration: Histogram<(typeof HTTP_LABEL_NAMES)[number]>;
  private readonly httpRequestErrors: Counter<(typeof HTTP_LABEL_NAMES)[number]>;
  private readonly rateLimitRejections: Counter<'route'>;

  constructor(db: DbClient) {
    this.registry = new Registry();

    this.httpRequestDuration = new Histogram({
      name: 'http_request_duration_seconds',
      help: 'HTTP request latency in seconds.',
      labelNames: HTTP_LABEL_NAMES,
      buckets: LATENCY_BUCKETS,
      registers: [this.registry],
    });

    this.httpRequestErrors = new Counter({
      name: 'http_request_errors_total',
      help: 'HTTP responses with a status of 400 or greater.',
      labelNames: HTTP_LABEL_NAMES,
      registers: [this.registry],
    });

    this.rateLimitRejections = new Counter({
      name: 'rate_limit_rejections_total',
      help: 'Requests rejected by the auth rate limiter.',
      labelNames: ['route'],
      registers: [this.registry],
    });

    const pool = db.pool;
    new Gauge({
      name: 'db_pool_connections',
      help: 'PostgreSQL pool connection counts.',
      labelNames: ['state'],
      registers: [this.registry],
      collect() {
        this.set({ state: 'total' }, pool.totalCount);
        this.set({ state: 'idle' }, pool.idleCount);
        this.set({ state: 'waiting' }, pool.waitingCount);
      },
    });

    new Gauge({
      name: 'sse_active_connections',
      help: 'Currently subscribed Server-Sent Events connections.',
      registers: [this.registry],
      collect() {
        this.set(liveEventBus.totalSubscriberCount());
      },
    });
  }

  /** Record one completed HTTP request. */
  observeHttp(observation: HttpObservation): void {
    const labels = {
      method: observation.method,
      route: observation.route,
      status_code: String(observation.statusCode),
    };
    this.httpRequestDuration.observe(labels, observation.durationSeconds);
    if (observation.statusCode >= 400) {
      this.httpRequestErrors.inc(labels);
    }
  }

  /** Record one auth rate-limit rejection for `route`. */
  recordRateLimitRejection(route: string): void {
    this.rateLimitRejections.inc({ route });
  }

  get contentType(): string {
    return this.registry.contentType;
  }

  render(): Promise<string> {
    return this.registry.metrics();
  }

  /** Drop metric state so a closed app does not leak into a later one. */
  close(): void {
    this.registry.clear();
  }
}
