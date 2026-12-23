# ADR-0107: Token estimate and context budget

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

Context-window and compaction decisions need a local, provider-independent
estimate. A run with `--replay` must not contact a token-count endpoint.
This slice implements 06 §17.1–17.2, the applicable rows of 06a §15,
SX-019, and the token-count rule of 16 §12.5.1.

## Decision

- `Galaxy.Base.Tokens.O200kTokenizer` counts ordinary text with `o200k_base`.
  The first nonempty count starts a background warmup and waits only if it
  has not finished; callers can start warmup earlier with `WarmUp()`.
  Loading reads an embedded gzip resource by a fixed name. It needs no
  network, runtime code generation, or reflection-based discovery.
  The build marks the resource as culture-neutral because MSBuild can
  interpret the `.bin` in `o200k_base.bin.gz` as a culture suffix.
- A session-owned LRU memoizes up to 256 text counts. Exact and sampled
  counts have separate keys; sampling is opt-in. It extrapolates from four
  evenly spaced windows and does not split UTF-16 surrogate pairs.
  The provider-independent tally adds message overhead, tool definitions
  and payloads, and reasoning. File estimates retain quarter tokens and
  measure decoded text data URLs and file names in UTF-16 units and
  binary payloads in bytes. Text data URLs default to UTF-8 and support
  `utf-8`, `utf-16`, `utf-16le`, `utf-16be`, `us-ascii`, and `iso-8859-1`.
  For `utf-16`, a byte-order mark selects the byte order; absent a mark,
  use big-endian. Unsupported charsets use the decoded byte count.
- Resolve the counting policy by behavior model, but share calibration
  by provider and wire model. Serialize updates in memory. Report the
  calibrated estimate and the estimate at the starting ratio, both rounded
  up. Usage missing input tokens and provider-run sub-inference do not
  train the ratio.
- Zero represents an absent budget input. A known context window caps
  the prompt limit at the remaining space after output reservation. Use
  the exact SX-019 variants for an exhausted window and for an output
  limit over the advertised maximum. The helper is not wired into the
  provider request path in this slice. P06.02 (limit resolution and token
  accounting) wires `effectivePromptLimit` and SX-019 into that path.
- Select the estimate before reaching provider token-count dispatch
  whenever a replay recording is configured. This change does not add
  the provider count endpoint or implement replay generation; live
  generation dispatch fails closed while replay owns it.

## Registered open points

| Point | Conservative choice |
|---|---|
| 06-4 C14: Calibration constants | Use weight 0.2 and accept samples in [0.5, 2.0]. Keep the 10% band as a provisional default for the later provider-counter slice; do not activate that endpoint here. Validate the defaults on measured sessions before retuning. |
| 06-4 C5: Source of the long-context limit | Use a known, explicitly supplied long-context prompt limit, including the GitHub Copilot exception from `billing.token_prices.long_context.max_prompt_tokens`. Do not infer this limit from a tier name or the static context window; without it, keep the ordinary prompt limit. |

## Provenance and verification

The [MIT license](https://github.com/openai/tiktoken/blob/79dc2c0533685b893616c78160b5d9e40876e724/LICENSE)
and [encoding definition](https://github.com/openai/tiktoken/blob/79dc2c0533685b893616c78160b5d9e40876e724/tiktoken_ext/openai_public.py)
were verified before importing the ranks. The [upstream rank file](https://openaipublic.blob.core.windows.net/encodings/o200k_base.tiktoken)
has SHA-256 `446a9538cb6c348e3516120d7c08b09f57c36495e2acfffe59a5bf8b0cfb1a2d`.
To reproduce the resource, decode the first column as base64 and verify
that the second column is the contiguous ascending rank (0–199997). Write
each token as one byte of length followed by its decoded bytes, then gzip
without a timestamp. Both published binary forms ship the
[third-party notice](../../NOTICE) and any files under `docs/licenses/`.

The Base tests cover the estimator, calibration and budget without live
providers. The fully trimmed NativeAOT fixture counts the same multilingual
text and matches the managed result.
