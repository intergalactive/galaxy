# ADR-0055: Settings Loading, Normalization, and Schema

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

Hand-edited settings need a forgiving startup read and must not be overwritten
when their JSON is broken. Editors and future settings surfaces need the same
types, choices, and defaults as the loader. This decision covers one explicitly
named file, not how the runtime discovers, trusts, or combines settings sources.

## Decision

- `SettingsFile` uses the JSONC parser, locked reread, and atomic publication
  from [ADR-0053](0053-advisory-lock-and-global-state.md). Comments, trailing
  commas, and comment-only documents are accepted. A malformed file reads as
  defaults plus `malformed-file` and cannot be changed through the store. A
  parseable file with an invalid setting reads with `invalid-value` and its
  registered fallback (or absence), but unrelated edits preserve the supplied
  value. Validation and clamping are a read projection, never a repair of the
  document. Only the key being edited is rewritten to its canonical spelling.
- Look up names within each known object, ignoring ASCII letter case and
  treating hyphen and underscore as interchangeable separators at canonical
  camelCase word boundaries. Separators may be omitted or mixed. Exact duplicate
  object members are reduced to their last value before validation, and
  validated objects expose that same set of members. For different spellings
  of the same key, the last member in the reduced object wins; an invalid
  alternative still produces a diagnostic. Unknown keys keep their spelling
  and value and report `unknown-key` at the boundary of the unknown subtree. Map identifiers
  are data, not setting names. In repo mode the exact names `__proto__`,
  `constructor`, and `prototype` are removed recursively, including inside
  arrays and opaque values. This does not authorize any repository override.
- A top-level `$schema` never contributes a setting, is never unknown, and is
  preserved on unrelated writes. A non-string is reported as `invalid-value`
  but is not a parse error; this honors the editor's string shape without
  overwriting the user's advisory data. No schema URL is fetched by the loader.
- A code table declares each leaf's path, kind, description, audience,
  choices, managed-only annotation, optional default, and validation rules.
  Object nodes declare their description and opt into a bare boolean alias
  where applicable. Otherwise a boolean does not stand for an object.
  Registered enums match exactly; integer clamps accept out-of-range integers
  and adjust their effective value; disjoint permitted-value rules reject
  values in the gap. Descriptions live in the string catalog. A separate set
  of reserved paths covers the documented top-level settings and fixed
  child names without claiming validation, defaults, or feature ownership.
  Named fields of array items or map entries are normalized without folding
  map identifiers.
- The standalone `Galaxy.SettingsGen` tool reads the runtime metadata and
  stays out of the product build graph. The contract build tool must not
  depend on runtime libraries: it builds with host properties that differ
  from those of NativeAOT references with the same intermediate paths.
  The settings tool emits `schemas/settings.metadata.json` for consumers
  and `schemas/settings.schema.json` (Draft 2020-12) for editors and
  release packaging. The schema allows unknown keys and references the canonical
  property schemas from alias patterns. Its shape checks describe parseable
  input, not the lenient recovery result. Annotate every declared property;
  JSON `null` as an annotation means there is no declared default and does
  not make `null` an admissible input. The same schema describes both sources
  after JSONC parsing and exact-duplicate reduction, and describes repository
  inputs after prototype stripping. `SettingsArtifacts.PrepareSchemaInput`
  applies that preprocessing for schema validators. In user mode it leaves
  subtrees that cannot affect shape checks untouched, without decoding their
  property names. User settings skip stripping; in a user feature-flag map
  even these names must have boolean values. A static editor checking the raw repository text may therefore flag
  an entry the repository loader discards.
- Both artifacts use ordinal ordering, fixed UTF-8 formatting and LF, no
  clock/environment inputs, and a reflection-free JSON writer. The existing
  schema job checks the checked-in bytes and compares two fresh generations
  on checkpoint runs. The contract-only lint and compatibility profile
  ([ADR-0006](0006-contract-schema-bundle-and-lint.md),
  [ADR-0041](0041-contract-schema-authoring-profile.md)) do not apply to
  configuration schema vocabulary; the same job applies the
  [golden gate](0011-schema-compat-and-golden-gates.md) discipline.

## Alternatives Considered

- Maintain a hand-written schema beside validation code. Rejected because
  case aliases, defaults, and permitted values would drift.
- Canonicalize arbitrary member names or apply a schema as the startup parser.
  Rejected because user identifiers must round-trip and invalid settings must
  not prevent startup or unrelated edits.
- Serialize the effective settings on a write. Rejected because that would
  replace invalid user values or insert defaults the user did not choose.

## Consequences

Only the currently owned proxy, logging, telemetry, and feature-flag settings
have validation and metadata. The named `builtInAgents`
and `voice` groups have no fixed child spelling list here: unknown members are
retained for their owners rather than guessed. Values use the store's JavaScript
number model; external schema validators may use different precision at its
limits. Source layering, trust, and schema publication remain separate work.

## Revision: Telemetry headers provider

[Issue #158](https://github.com/intergalactive/galaxy/issues/158) defines
`telemetry.headersProvider` as an optional object. It requires `path`, an
absolute executable path on the host. `args` is a string array and defaults
to `[]`. `refreshIntervalMs` is an integer and defaults to 900,000 ms; values
outside 60,000–86,400,000 ms are clamped. An absent provider is off. Invalid
shapes, including extra fields, report `invalid-value` and disable any
lower-priority provider. An omitted setting or optional field does not
override another layer; provider defaults fill gaps after resolution.
The portable editor schema recognizes Unix and Windows path forms; the loader
also checks that the path is fully qualified on the current host, including
both a server and share for Windows UNC paths. Windows namespace prefixes
(`\\?\`, `\\.\`, and `\??\`) must be followed by a rooted drive path or
`UNC\server\share`; they are not ordinary UNC servers. Exact `\\?\` and
`\??\` prefixes require backslash separators, while normalized device forms
such as `\\.\` and `//?/` allow either separator.

Execution belongs to the telemetry slice. The exporter will invoke `path`
directly with `args`, without a shell, at startup and then at the configured
interval. Each call has a 10 s timeout and must return a single JSON object
of string values on stdout, at most 64 KiB, to replace the headers. A nonzero
exit, timeout, or invalid output keeps the previous headers and logs one
warning. Header values are never logged.
