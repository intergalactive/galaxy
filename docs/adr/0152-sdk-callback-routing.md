# ADR-0152: SDK callback routing

- **Status:** Accepted
- **Date:** 2026-12-26

## Decision

The SDK chooses one delivery path per feature. For broadcasts, the SDK
answers by RPC using the event's `requestId`; the runtime decides which
valid answer wins. For direct requests, the SDK answers the request ID on
the same connection. Do not register an SDK handler on both paths for the
same feature, even if the runtime also broadcasts a prompt for other clients.

| Feature | SDK delivery |
| --- | --- |
| External tools, permissions, elicitation, MCP OAuth, slash commands | Broadcast event + answer RPC |
| Hooks, `ask_user` question, exit plan mode, shell authentication, system-message transforms, session filesystem, provider bearer tokens, network, LLM request interception, canvases, skill provider, memory store, workflows, installation confirmation | Server→client request |

Route requests on the existing RPC worker. The SDK recognizes the method
before reading `sessionId`, and uses the session map only for session-scoped
methods. The RPC engine still owns starting, cancellation, the response
writer and discarding late results. Routing refusals use their own wire
messages; handler failures, including self-cancellation, are not allowed to
masquerade as protocol refusals or runtime cancellation.

Snapshot global handlers before connecting, and publish per-session handlers
with the session object before sending its creation request. For operations
with a session ID, raw create, resume and delete share the same per-ID
initialization queue as managed creation. Raw calls do not publish or mutate
managed session objects. The managed resume and delete APIs can use the same
queue when added. Event subscribers remain on their own ordered queue and
broadcast tool work remains concurrent.

This change binds the shared routing contract to `userInput.request` and
`installations.confirm` without advertising either feature in negotiation or
adding their feature-specific public APIs.
