# The micro-frontend calls the API directly; the API is the BFF

**Status**: accepted

The Host and Remotes call this Fastify service directly. There is no
composition or gateway layer: Refine's data provider already owns fetching, and
a second aggregation layer would duplicate it. The auth model is the one the
micro-frontend already implements (`template-reactjs-micro-frontend` ADR-0003
and ADR-0027): a bearer access token held in memory and mirrored to
sessionStorage, `Authorization: Bearer` on JSON calls, and
`?access_token=…&channel=…` on the SSE stream because `EventSource` cannot set
headers. CORS is environment-driven. Phase 1 adds no endpoints, no cookies, and
no CSRF surface.

## Considered Options

- **httpOnly cookie session + CSRF**: safer against token theft, but the static
  SPA has no server runtime to set the cookie and the frozen contract returns
  tokens in JSON. Requires a frontend and contract change. Rejected for now.
- **Composition BFF** (a `/bff/bootstrap` aggregate): duplicates Refine's data
  provider and adds a second source of truth for the same resources. Deferred;
  additive if the shell later needs one call.
- **Runtime micro-frontend config** (`/mf-config.json`): the frontend's ADR-0029
  explicitly deferred runtime configuration in favour of stable Remote URLs and
  build-time env. Deferred here too.
- **Gateway proxying downstream services**: no downstream services exist.
  Rejected.

## Consequences

- The frontend works unchanged against the new backend: same paths, tokens,
  headers, SSE query form, and error envelope.
- The access token appears in the SSE query string; request logging must redact
  `access_token`.
- `CORS_ORIGINS` must cover the Host origins, plus standalone Remote dev origins
  when a Remote is run outside the Host.
- Any future composition or runtime-config endpoint is additive to the frozen
  contract, not a rework of this decision.
