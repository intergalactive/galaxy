# ADR-0139: Built-in tool eligibility and ordering

- **Status:** Accepted
- **Date:** 2026-12-25

## Context

The tools a session can offer depend on its platform, model policy, and
explicit requests. Reordering unchanged definitions can invalidate a provider
prompt cache. Eligibility is not permission to offer or execute a tool.

## Decision

Initialize the built-in catalog from an immutable snapshot of session facts:
shell platform, offline mode, resolved model tool variants, and requested names.
Do not infer a working directory or workspace root. Keep the result on the
session so a later model choice does not rebuild the tools.

The deterministic built-in catalog and its definition data live in the shared
base layer. Core supplies session facts and stores the result. Tool invocation
and effectful adapters stay in the tools leaf; neither Core nor the runtime
composition project references that leaf.

Use a fixed 26-row assembly plan with deferred rows left inert. Rows 25 (GitHub)
and 26 (CI) offer no tools until their owning features land. Assembly positions
are independent of tool sort ranks. Resolve model tool options through the
model catalog. Overlay the local editing defaults on local
server models, but honor explicit tool overrides. Keep the split editing set
when no patch descriptor is installed. The freeform adapter can project an
installed descriptor to a function without changing the provider converters.

Treat omitted requests as the standard set and an explicit empty list as no
requests. Wildcards do not opt into literal-only tools. Stably sort built-ins
by their fixed ranks, then append the MCP block, external tools, and the tool
search definition in that order.

An offline session reports `web_fetch` only when requested and otherwise
allowed by the session's tool policy, even while the network tool's
implementation is deferred. This reports offline suppression, not an execution
capability. Other network entries will be added with their owning features.
The existing session policy and permission gates remain in place; eligibility
alone does not populate `activeTools`.

## Open specification questions

- The shell process flag override shape is unspecified. Keep overrides opaque
  until the launcher defines their platform-specific values. Omission keeps
  the platform defaults.

## Alternatives considered

- Sorting all sources by name would reorder built-ins and mix tool sources.
- Resolving variants on every request would let a model switch change cached
  tool definitions.
- Registering tool handlers for catalog-only definitions would conflate
  eligibility with runtime execution.
