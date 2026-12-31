# String catalogs

## Tier-2 interface strings

The [active resource](../src/Galaxy.Base.Strings/InterfaceStrings.gs) is the only
product source of tier-2 wording. Call `InterfaceStrings.Format(id, slots)` with
an array of `StringSlot` values, or `Format(id)` for an unslotted message.
Names are case-sensitive. Missing, extra and duplicate slots are errors;
replacement values are never parsed again. See [ADR-0039](../docs/adr/0039-tier2-string-catalog-and-test-map.md)
for ownership and enforcement.

## Verify and regenerate

Editor descriptions for `settings.json` live in
[`SettingsStrings`](../src/Galaxy.Base.Strings/SettingsStrings.gs), separate
from the tier-2 message IDs. Every description and the settings schema's
input comment are mapped to `SettingsArtifactsAreDeterministicAndUseCatalogAnnotations`
in [SettingsTests](../test/Galaxy.SchemaGen.Tests/SettingsTests.gs).

From the repository root, build the managed assemblies before checking them:

```sh
dotnet build Galaxy.slnx -c Release
dotnet run --project tools/Galaxy.StringCatalog -c Release --no-build -- verify
dotnet test Galaxy.slnx -c Release --no-build
```

`verify` defaults to the current directory and Release outputs. Use `--root`
and `--configuration` to select another checkout or configuration. CI verifies
the committed index against canonical serialization and checks the parser on
fixtures. Public CI has no interface-strings source document. When you have
the Markdown, use `verify --source "$MARKDOWN_FILE"` to regenerate in memory
and fail on any difference. To refresh the committed index:

```sh
dotnet run --project tools/Galaxy.StringCatalog -c Release --no-build -- \
  parse --source "$MARKDOWN_FILE" --out strings/strings.index.json \
  --intent-from strings/strings.index.json
```

The [index](strings.index.json) stores ordered literal parts, separators,
contract word targets and embedded tokens, not instruction prose. Editorial
references to methods, fields and enum keys aren't messages. Double-backtick
spans lose one pair of padding spaces. `⏎` in a span means LF. Between spans,
`⏎`, `·` and `/` separate strings; only a one-message layout joins lines with
LF (`⏎ ⏎` inserts a blank line). `pairs` groups provider-specific two-line
messages; `fixedFirst` combines a shared first line with each second-line
alternative and retains the following group of slot values separately.

## Promote an ID

1. Move it from [pending](pending-ids.txt) into the active resource. Every
   indexed ID, including aliases, belongs to exactly one set. Never reintroduce
   a `withdrawnIds` entry. `StringEntry.Alias(id, target)` shares an active
   canonical key. An optional **one-based** line number projects just that
   line and its slots when formatting, as in `S08-013` → line 2 of `S18-027`.
   `Resolve` still returns the canonical resource.
2. Copy the exact pattern or ordered array of patterns. Select alternatives
   with `Format(id, variant, slots)`; the **zero-based** variant defaults
   to 0. Declare the entry's slot bindings in the resource; each alternative
   requires only the declared slots it uses. Supply original wording
   for `{contract}`; count only its whitespace-separated words against the
   inclusive ±25% bound. Review angle tokens in complete contract examples,
   including those embedded in a longer example. The expanded resource must
   use every declared slot; it need not emit literal examples of surrounding
   markup.
3. Add the owning slice and an xUnit test to [the map](strings.map.json).
   The test itself must load the ID (`ldstr`) or reference its `StringKeys`
   field or accessor (`S01-001` → `S01_001`) on a reachable normal control-flow
   path, including `finally` handlers run on `leave`. The checker includes
   compiled async state machines, but does not count
   loads confined to delegates, helpers or exception-only paths. A statically
   skipped test doesn't count. OS-gated facts and theories are valid. Seed entries list
   the planned emitting slice and use formatter behavior tests until that
   slice supplies tests of the exact text at the emission point.

The architecture suite checks the `#US` heap of every solution product except
`Galaxy.Base.Strings` for exact catalog literals, including pending ones. Contract
tokens such as `task_complete` are not messages. Each [allowlist](literal-lint-allowlist.txt)
line is an assembly name (or `*`) followed by a space and a JSON string. Use
exact exceptions, such as the `Autopilot` seam name in Core only.

## Angle brackets

- Review the index `slots` mapping and optional `literals` list when adding or
  changing rows. Use matching `SlotBinding(spelling, publicName)` declarations
  for every variable in an active resource. For example,
  `SlotBinding("n", "n")` substitutes `<n>` in `S08-064` while `<note>` and
  `</note>` stay literal. With no declarations, everything stays literal,
  including angle-bracketed prose like `S06-003`.
- Declare every bare `<name>` in `slots` or `literals`, never both, even if
  it looks like the opening tag of a pair. Verification does not match tags.
  A literal declaration covers all bare occurrences in the entry, even
  text like `Approval reason: <reason>`; review that intent against the source.
  Closers, self-closing tags and attributed tags need no declaration, and a
  slot cannot have the same name as one anywhere in the entry or overlap
  literal XML.
- Public names start with an ASCII letter and use only ASCII letters, digits,
  spaces, `_`, `-` and `.`. Active spellings follow the same grammar except
  the exact `<m:ss>` token (`minutesSeconds`) and the exact
  `<names joined by ", ">` token in `S08-001` (`joined names`) and
  `<file|directory>` in `S08-042` (`pathKind`). Other
  nonconforming source descriptors in pending rows retain their reviewed
  intent and require a supported spelling before promotion.
- S01-011 binds the catalog's repeated `<true|false>` spelling to independent
  server and host results. Its binding names the second slot separately.
- Public slot names cannot use reserved model tags. To preserve exact source
  spellings such as `<name>` in non-model strings, map them to distinct public
  names, e.g. `SlotBinding("name", "suggestion")` for `S15-068`.

## Tier-3 identity prompts

The identity prose for spec 07 §4.3.1 lives in
[`PromptStrings`](../src/Galaxy.Base.Strings/PromptStrings.gs), outside the
tier-2 index. Register each key in [the prompt map](prompt-strings.map.json).
The verifier checks the map against the resource keys and their named contract
tests. Those tests check the rendered text for directive evidence and inclusive
word-count bounds; separate raw request goldens pin its layout.
