# ADR-0080: Provider dispatch and HTTP attempts

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

Route planning can describe providers and wires that the runtime cannot yet
send to. An outbound attempt needs an enabled route, session credentials,
and distinct request identity even when a turn retries.

## Decision

- Dispatch only OpenAI Chat Completions and Anthropic Messages over HTTP.
  Their catalog entries append `POST /chat/completions` or
  `POST /v1/messages` to the configured path, preserve the query, and omit
  the fragment. Reject every other provider and wire before client creation.
  A delegated backend has no HTTP dispatcher.
- The session owns provider instances keyed by provider ID and kind. The
  single configured provider uses its normalized type as its registry ID.
  Model availability is a local catalog of candidates on the standard vendor
  endpoints, not an account entitlement check. Custom endpoints are not probed.
- A disposable turn owns its provider client; no provider client or credentials
  are cached in the registry for reuse by another turn. The engine still owns
  the underlying stateless connection pool and the existing fetch safeguards.
- Assemble static headers, then credentials, wire headers, configured
  headers, and request extras, replacing names without regard to case. A
  static bearer token still wins for `Authorization`; API-key collisions warn
  without exposing values. Register the effective attempt credentials for
  redaction through response disposal. This narrows the credential precedence in
  [ADR-0072](0072-provider-config-and-static-credentials.md).
- The default User-Agent identifies Galaxy and includes a client label only
  when supplied. Exclude SDK imitation, editor identity, and tracing headers,
  even when configured. Disable automatic trace propagation on provider fetch
  connections. Messages carries the API version; builders can opt into
  feature betas for requests that need them, with no default beta.
- Generate request and correlation IDs for each attempt. Keep the call ID for
  the whole turn. Protect the generated request ID from header overrides and
  retain the exact endpoint and transport as local metadata. Only the request
  ID is sent. Filter tool definitions with the caller's enabled/allowed set
  before conversion. On Chat, omit tool-choice and parallel-call options if
  filtering leaves no tools. Write empty assistant content in the final
  body when content is missing or null and there are no tool calls. For
  o-series behavior IDs, omit the default temperature and send the completion
  token limit under its wire name.
- Set `stream: true` and default to `Accept: text/event-stream` on generation
  attempts regardless of converter output. Only explicit Messages cache
  keep-alives with a zero token limit use `stream: false` and default to
  `Accept: application/json`. Check the token limit using the same numeric
  normalization as request serialization.

## Decision update — 2026-12-22

- The credential header, `X-Request-Id`, `Accept`, `Content-Type`, and
  `Content-Length` are runtime-owned. Ignore configured conflicts with a
  warning, and drop conflicting request extras with a warning. Names compare
  case-insensitively. Other configured headers replace same-named wire headers,
  and request extras replace configured headers.
- `Accept` is `text/event-stream` for generation and `application/json` only
  for Messages cache keep-alives. Every attempt has its own `X-Request-Id`.
  The dispatcher does not infer a Messages beta from the body or send a default;
  builders supply any betas explicitly.
- Static catalog entries describe models but do not make them available, even
  on standard vendor endpoints. The registry lists only declared models until
  discovery is implemented. An explicitly named model remains usable without
  listing. Do not probe a host beyond discovery; only defined provider-specific
  fallback lists can substitute for discovery.

Decided in [#295](https://github.com/intergalactive/galaxy/issues/295) and
[#298](https://github.com/intergalactive/galaxy/issues/298).

## Consequences

Converters and the turn loop can use this dispatch seam without changing
provider admission. Account discovery, other transports, and turn-loop retry
policy remain separate.
