# Tier-2 interface strings

The [active resource](../src/Galaxy.Base/Strings/InterfaceStrings.gs) is the only
product source of tier-2 wording. Call `InterfaceStrings.Format(id, slots)` with
an array of `StringSlot` values, or `Format(id)` for an unslotted message.
Names are case-sensitive. Missing, extra and duplicate slots are errors;
replacement values are never parsed again. See [ADR-0009](../docs/adr/0009-tier2-string-catalog-and-test-map.md)
for ownership and enforcement.

## Verify and regenerate

From the repository root, build the managed assemblies before checking them:

```sh
dotnet build Galaxy.slnx -c Release
dotnet run --project tools/Galaxy.StringCatalog -c Release --no-build -- verify
dotnet test Galaxy.slnx -c Release --no-build
```

`verify` defaults to the current directory and Release outputs. Use `--root`
and `--configuration` to select another checkout or configuration. Tests and
verification need only the committed files. To refresh the index, supply an
interface-strings Markdown document explicitly:

```sh
dotnet run --project tools/Galaxy.StringCatalog -c Release --no-build -- \
  parse --source "$MARKDOWN_FILE" --out strings/strings.index.json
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
   line and its slots, as in `S08-013` → line 2 of `S18-027`.
2. Copy the exact pattern or ordered array of patterns. Select alternatives
   with `Format(id, variant, slots)`; the **zero-based** variant defaults
   to 0. Each alternative requires only its own slots. Supply original wording
   for `{contract}`; count only its whitespace-separated words against the
   inclusive ±25% bound.
3. Add the owning slice and an xUnit test to [the map](strings.map.json).
   The test itself must load the ID (`ldstr`) or reference its `StringKeys`
   field or accessor (`S01-001` → `S01_001`). The checker follows compiled
   async and lambda bodies, not ordinary helpers. A statically skipped test
   doesn't count. OS-gated facts and theories are valid.

The architecture suite checks the `#US` heap of every solution product except
`Galaxy.Base` for exact catalog literals, including pending ones. Contract
tokens such as `task_complete` are not messages. Each [allowlist](literal-lint-allowlist.txt)
line is an assembly name (or `*`) followed by a space and a JSON string. Use
exact exceptions, such as the `Autopilot` seam name in Core only.

## Angle brackets

- Paired XML tags remain literal, including `<error>` (`S08-065`),
  `<note>` (`S08-064`), `<active_workflows>` (`S07-011`) and
  `<system_reminder>` (`S18-023`, `S18-059`). Inner slots such as `<n>`
  still require values. Closing tags are never slots.
- Use `StringEntry.Literal` for angle-bracketed prose (`S06-003`,
  `S18-013` and its alias `S06-004`) or a literal tag mentioned in text
  (`<agent_message>` in `S18-054`).
- Otherwise `<path>` and descriptive names such as `<agent id>` denote
  slots. The [formatter](../src/Galaxy.Base/Strings/StringEntry.gs) reserves
  the model tag index (§12), including GitHub attachment tags. Non-model
  rows use `<name>` (60 rows), `<server>` (12), and `<location>` (`S06-039`)
  as variables. To keep their exact spelling, explicitly declare **all**
  slots using `SlotBinding(spelling, publicName)`, e.g.
  `SlotBinding("name", "suggestion")` for `S15-068`. Undeclared angle text
  stays literal; public slot names still cannot be reserved.
