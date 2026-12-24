# ADR-0101: Shared YAML reader and profiles

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

Recordings, agent definitions, and workflows need a shared YAML reader.
Before this change, the product did not parse or emit YAML; the session
record filename in [ADR-0097](0097-session-directory-and-loopback-tcp.md)
is a design decision, not an existing reader or writer. S11 implemented an
in-house reader for its probe.

## Decision

Promote the [S11 reader](../../spikes/S11-sqlite-yaml/VERDICT.md#verified-behavior)
to `Galaxy.Base.Yaml`. The spike now adapts the shared tree to its existing RPC
format instead of retaining a second parser. No library dependency, reflection
binding, or dynamic code is needed.

`YamlNodeReader.Parse` requires a UTF-8 byte budget and a construct profile.
The byte budget is checked before decoding and parsing. Separate limits cap
nesting, source lines, tree records, and decoded scalar bytes. Maps preserve
entry order and duplicates; keys have their own source position and scalar
style. Nodes and parse exceptions report one-based lines and UTF-16 columns.
The reader checks source characters against YAML's printable set before
interpreting escapes. Profiles can set resource limits for their inputs.
Scalar kind and style are independent: for example, `true` is a boolean and
`"true"` is a string. Scalar text is retained without narrowing integer values
or binding to a consumer's schema.

The recordings profile enables block and flow mappings and sequences,
strings, integers, finite floating-point numbers, booleans, nulls, and literal block strings. Anchors,
aliases, and tags are rejected without resolving them. Folded block strings
are available only to profiles that opt in. Directives, explicit complex keys,
and multiple documents are outside the product reader's subset. The spike
retains its own compatibility behavior for front-matter fences and directives.

The [recording number decision](https://github.com/intergalactive/galaxy/issues/350#issuecomment-8010900300)
uses unquoted digits for integers (with a minus sign when negative), and the
shortest round-trip decimal representation for other finite IEEE 754 doubles,
such as `0.5`, `0.00042`, and `0.30000000000000004`. Readers accept valid YAML
decimal spellings, including `1e-3` for `0.001`. Non-finite numbers are never
written and make a recording malformed. Only `.inf`, `.Inf`, `.INF` (each
optionally signed) and `.nan`, `.NaN`, `.NAN` are special spellings; mixed-case
variants such as `.iNf` and `.nAn` remain strings.

`retryAfter`, `costUsd`, and numbers inside response formats can be fractional.
Number-typed fields do not coerce strings: `retryAfter: "0.5"` is invalid.
`YamlNumbers` reads plain decimal numbers and emits canonical decimal text.
Recording consumers hash and compare response formats and stamps in canonical
form, so `0.5` and `5e-1` compare equal. Schema defaults, field validation,
and handling unknown fields belong to the recording consumer.

## Alternatives considered

S11's [library evaluation](../../spikes/S11-sqlite-yaml/FINDINGS.md#2-yaml-nativeaot-evaluation-yamldotnet-1811-vs-in-house-yamlnodereader)
measured a roughly 1.07 MiB full-trim NativeAOT increase with YamlDotNet's
document loader. The tested assembly lacked trim/AOT compatibility
annotations, and the loader expanded aliases. Its lower-level parser avoided
expansion but still linked the runtime regex engine. S11's own reader passed
full-trim NativeAOT fixtures across eight RIDs. Promoting it retains that
tested implementation with no new dependency.

## Consequences

Consumers compose named profiles; they do not fork the parser. The shared
fixture table checks trees, positions, diagnostics, and size limits on JIT.
The existing fixture project builds a single small full-trim NativeAOT
executable for parity on the Linux x64 CI leg, with no additional CI job.
