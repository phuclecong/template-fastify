import { describe, expect, it } from 'vitest';

import { loadConfig } from '../../src/config/index.js';
import { isTracingEnabled, otlpTraceUrl, startTracing } from '../../src/observability/tracing.js';

describe('OpenTelemetry tracing', () => {
  it('stays disabled when no OTLP endpoint is configured', () => {
    const config = loadConfig({ NODE_ENV: 'test', OTEL_EXPORTER_OTLP_ENDPOINT: '' });

    expect(isTracingEnabled(config)).toBe(false);
    expect(startTracing(config)).toBeNull();
  });

  it('enables tracing only when an OTLP endpoint is set', () => {
    const config = loadConfig({
      NODE_ENV: 'test',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318',
    });

    expect(isTracingEnabled(config)).toBe(true);
  });

  it('derives the OTLP/HTTP traces path from the collector endpoint', () => {
    expect(otlpTraceUrl('http://collector:4318')).toBe('http://collector:4318/v1/traces');
    expect(otlpTraceUrl('http://collector:4318/')).toBe('http://collector:4318/v1/traces');
    expect(otlpTraceUrl('http://collector:4318/v1/traces')).toBe('http://collector:4318/v1/traces');
  });

  it('accepts a configurable root sampling ratio', () => {
    expect(loadConfig({ OTEL_TRACES_SAMPLER_ARG: '0.25' }).otelTracesSamplerArg).toBe(0.25);
    expect(() => loadConfig({ OTEL_TRACES_SAMPLER_ARG: '1.5' })).toThrow(/OTEL_TRACES_SAMPLER_ARG/);
  });
});
