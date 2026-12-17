# Tier-2 interface strings

The [active resource](../src/Galaxy.Base/Strings/InterfaceStrings.gs) is the only
product source of tier-2 wording. Call `InterfaceStrings.Format(id, slots)` with
an array of `StringSlot` values, or `Format(id)` for an unslotted message.
Names are case-sensitive. Missing, extra and duplicate slots are errors;
replacement values are never parsed again.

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
contract word targets and embedded tokens, not instruction prose. Double-backtick
spans lose one pair of padding spaces. `⏎` in a span means LF. Between spans,
`⏎`, `·` and `/` separate strings; only a one-message layout joins lines with
LF (`⏎ ⏎` inserts a blank line). `pairs` groups provider-specific two-line
messages; `fixedFirst` combines a shared first line with each second-line
alternative. `aliasOf` identifies a shared key; `aliasLine` records a reference
to only one line, not an alias for the whole message.

## Promote an ID

1. Move it from [pending](pending-ids.txt) into the active resource. Every
   indexed ID, including aliases, belongs to exactly one set. Never reintroduce
   a `withdrawnIds` entry. Whole aliases must target an active canonical key.
2. Copy the exact literal pattern. Supply original wording for `{contract}`;
   only that wording counts toward the inclusive ±25% bound, in whitespace-
   separated words. Do not flatten independent alternatives into one message.
3. Add the owning slice and an xUnit test to [the map](strings.map.json).
   The test itself must load the ID (`ldstr`) or reference its `StringKeys`
   field or accessor (`S01-001` → `S01_001`). The checker reads the compiled
   method, not source text or helper bodies. The architecture suite also
   checks the `#US` heap of every solution product except `Galaxy.Base`,
   including pending literals. [Exceptions](../tools/Galaxy.StringCatalog/CatalogChecks.gs)
   cover punctuation and the `Autopilot` seam name in Core only.

The [formatter](../src/Galaxy.Base/Strings/StringEntry.gs) reserves the model
tag index (§12), including GitHub attachment tags. The Markdown index is
lossless for these spellings: structural `<system_reminder>` in `S18-023`
is not a variable, while non-model rows use `<name>` (60 rows), `<server>`
(12), and `<location>` (`S06-039`) as variables. These rows remain pending;
before activation, distinguish literal markup and bind ambiguous placeholders
to non-reserved names rather than weakening the tag check. `<path>` is not
reserved.
