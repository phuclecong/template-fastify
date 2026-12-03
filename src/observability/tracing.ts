import { FastifyOtelInstrumentation } from '@fastify/otel';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg';
import { UndiciInstrumentation } from '@opentelemetry/instrumentation-undici';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  AlwaysOnSampler,
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
  type Sampler,
} from '@opentelemetry/sdk-trace';
import { NodeSDK } from '@opentelemetry/sdk-node';
import {
  ATTR_DEPLOYMENT_ENVIRONMENT_NAME,
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from '@opentelemetry/semantic-conventions';

import type { Config } from '../config/index.js';

const SERVICE_NAME = 'template-fastify';
const SERVICE_VERSION = '0.1.0';

/** Production samples a fraction of traces; development keeps every trace. */
const PRODUCTION_SAMPLE_RATIO = 0.1;

export interface TracingHandle {
  shutdown(): Promise<void>;
}

interface ActiveTracing {
  sdk: NodeSDK;
  instrumentation: FastifyOtelInstrumentation;
}

let active: ActiveTracing | undefined;

/** True when an OTLP endpoint is configured; without one tracing stays off. */
export function isTracingEnabled(config: Pick<Config, 'otelExporterOtlpEndpoint'>): boolean {
  return config.otelExporterOtlpEndpoint !== undefined;
}

/** True once {@link startTracing} has started an exporter. */
export function isTracingActive(): boolean {
  return active !== undefined;
}

/** Normalize the configured collector endpoint to the OTLP/HTTP traces path. */
export function otlpTraceUrl(endpoint: string): string {
  const base = endpoint.replace(/\/+$/, '');
  return base.endsWith('/v1/traces') ? base : `${base}/v1/traces`;
}

function samplerFor(config: Config): Sampler {
  const ratio =
    config.otelTracesSamplerArg ?? (config.nodeEnv === 'production' ? PRODUCTION_SAMPLE_RATIO : 1);
  return ratio >= 1
    ? new AlwaysOnSampler()
    : new ParentBasedSampler({
        root: new TraceIdRatioBasedSampler(ratio),
      });
}

/**
 * Start the OpenTelemetry Node SDK when (and only when) an OTLP endpoint is
 * configured. Returns `null` in the disabled case, so callers do not special
 * case configuration.
 *
 * Must run before the app modules are imported for auto-instrumentation to
 * patch Fastify/pg/undici at load time (the entrypoint dynamic-imports
 * `app.ts` afterwards). `registerOnInitialization` lets `@fastify/otel` hook
 * Fastify's module initialisation.
 */
export function startTracing(config: Config): TracingHandle | null {
  const endpoint = config.otelExporterOtlpEndpoint;
  if (endpoint === undefined) {
    return null;
  }

  const instrumentation = new FastifyOtelInstrumentation({ registerOnInitialization: true });

  const sdk = new NodeSDK({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: SERVICE_NAME,
      [ATTR_SERVICE_VERSION]: SERVICE_VERSION,
      [ATTR_DEPLOYMENT_ENVIRONMENT_NAME]: config.nodeEnv,
    }),
    sampler: samplerFor(config),
    traceExporter: new OTLPTraceExporter({ url: otlpTraceUrl(endpoint) }),
    instrumentations: [
      instrumentation,
      new HttpInstrumentation(),
      new PgInstrumentation(),
      new UndiciInstrumentation(),
    ],
  });

  sdk.start();
  active = { sdk, instrumentation };

  return {
    async shutdown() {
      await sdk.shutdown();
      active = undefined;
    },
  };
}
