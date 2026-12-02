# Contract-first conformance without generated-document equality

**Status**: accepted

The handwritten `docs/openapi.yaml` remains the single source of truth. Zod
route schemas validate requests at the boundary, and `@fastify/swagger`
generates developer documentation at `/docs`; the generated document is
deliberately not compared with the contract. Conformance is enforced
behaviorally instead: `openapi-typescript` produces compile-time types from the
contract, a coverage test proves every contract path/method/`operationId` is
registered (with a shrinking allowlist during the port), and integration tests
validate actual response bodies against the contract's response schemas, with
explicit assertions for headers (`x-total-count`, CSV `Content-Type`/
`Content-Disposition`) and SSE frames.

## Considered Options

- **Generated document as the source of truth**: would make the implementation
  the agreement and force every consumer to regenerate. Rejected; the frontend
  already consumes the checked-in contract.
- **Full structural diff between the generated and handwritten documents**:
  Fastify-generated schemas carry implementation details the hand-authored
  contract does not, producing false positives while missing behavioral drift.
  Rejected.
- **Operation coverage only**: catches missing endpoints but not wrong payloads
  or status codes. Rejected; response validation is the real gate.

## Consequences

- The contract may change only additively during the port. Breaking changes are
  a separate, deliberate frontend-visible decision.
- Zod schemas mirror the contract rather than being derived from Drizzle tables;
  `drizzle-zod` is limited to persistence-shaped internal inputs.
- Zod validation failures map to `422 validation_error`; semantic failures stay
  `400`; conflicts stay `409`. Fastify's default `400` for schema errors is
  overridden.
- Generated docs may lag the implementation, but behavior cannot drift silently:
  the response-validation and operation-coverage tests fail.
