# Observability baseline: pino, Prometheus, OpenTelemetry

**Status**: accepted

The service ships structured JSON logs through pino (request IDs, secret
redaction), Prometheus metrics through `prom-client`, and OpenTelemetry traces
exported over OTLP, with auto-instrumentation for Fastify, `pg`, and undici.
`GET /api/v1/health` and `GET /api/v1/ready` are operational endpoints outside the frozen contract,
as is the top-level `/metrics`; readiness and metrics are not publicly exposed.
A Compose `observability`
profile provides an OTel Collector, Prometheus, and Grafana/Tempo; the service
runs without the profile. Phase 1 ships no vendor SDK and no endpoint that
ingests frontend telemetry.

## Considered Options

- **Logs + metrics only**: tracing is named in the requirement and is cheap to
  add with auto-instrumentation. Rejected.
- **Vendor SDK (Sentry/Datadog)**: adds lock-in, credentials, and an egress
  surface a template should not impose. Rejected; the OTLP boundary keeps
  vendors replaceable.
- **Frontend telemetry ingestion** (implementing the micro-frontend's deferred
  `LogSink`): a real feature, but additive and out of parity scope. Deferred;
  can be added later without touching the observability backbone.

## Consequences

- Redaction covers `Authorization`/`Cookie` headers, the `access_token` query
  parameter, passwords, and reset tokens; emails and titles stay out of metric
  labels.
- Trace sampling is configurable (full in development, sampled in production);
  the exporter is disabled when no OTLP endpoint is configured.
- `/metrics` and `GET /api/v1/ready` are reachable only on the internal network
  and are not listed in `docs/openapi.yaml`.
- SSE connections, rate-limit rejections, and database pool saturation get
  metrics so the single-replica phase's limits are visible.
