# ADR-0210: Chat completion options and the local thinking-off fallback

- **Status:** Accepted; interim, pending [#729](https://github.com/intergalactive/galaxy/issues/729)
- **Date:** 2026-12-29
- Slice: P03.129

Every Chat Completions call now gets its common fields and exactly one
completion-options branch in `ChatRequestOptions.FinalizeWireBody`. Local
servers that reject their thinking-off control get one retry with the next
control, and the runtime remembers the rejection for the process lifetime.
Session create and resume report `effectiveSampling`, which is built by the
same code path as the next real request but sends nothing.

## Common fields

The body carries `model` and `messages`, plus these fields:

- `tools` only when the list is non-empty, and `tool_choice` only with tools.
- `max_tokens` only when it is non-zero.
- `stream: true` with `stream_options.include_usage`.
- `parallel_tool_calls: false` only when `allowMultipleToolCalls` is false.
  The field is absent when the option is unset.
- `seed` from the session's `samplingSeed` on every call. Create and resume
  accept a `samplingSeed` in the 31-bit range and echo it in
  `sessionConfiguration`. A warm resume can replace it.

## One branch per call

`ChatCompletionFacts` collects the resolved effort, the thinking budget, the
configured temperature, the seed, the server kind and the provider class. The
first matching branch wins:

| Branch | Condition | Wire fields |
| --- | --- | --- |
| Local thinking-off | Effort `none` on `serverKind` `ollama` or `llama-server` | `ollama`: `reasoning_effort: "none"` (the one Chat exception for `none`). `llama-server`: `chat_template_kwargs: {enable_thinking: false}`. Then the default-sampling omission rule applies. |
| Provider effort | The model has effort levels and a resolved effort | `reasoning_effort`. Hosted `openai` and `azure` models that require it get `temperature: 1` instead of a configured temperature. |
| Thinking budget | The policy's `clientOptions.thinkingBudget` | `thinking_budget` |
| Default sampling | Otherwise | `temperature`, `top_p: 0.95`, and both penalties `0` |

The default-sampling block is omitted on a custom OpenAI-compatible provider
for a model id that does not start with `gpt-4`. Only an explicitly
configured temperature is still sent. A custom provider is an `openai`-type
provider whose base URL host is not `api.openai.com`, a `local_model`
provider, or a local server. An explicitly configured temperature is
`service.agent.temperature`, or a numeric `temperature` already present on
the canonical body. Its raw number text is preserved.

## Thinking-off fallback

`ChatThinkingControlSupport` lives on `EngineFetch`, so one instance serves
the whole process. It records which controls a server rejected. The control
is chosen per call:

- `ollama` sends `reasoning_effort`. After a rejection it sends `think: false`,
  and after that rejection it sends no control.
- `llama-server` sends `chat_template_kwargs`. After a rejection it sends no
  control.

A 400 rejects a control only when the error names that field. If the error
has a `param`, it must equal the field. Otherwise an error message must reject
the field itself, for example "unknown field `think`", "Unsupported param:
`chat_template_kwargs`", "invalid reasoning value" or "`think` is not
supported". A bare mention, such as a tool named `think` or quoted user
content, is not a rejection. Ollama names the fields `reasoning` and
`thinking` in its errors, so those spellings also count. A rejection sets the request-shape recovery flag that an Anthropic
thinking-binding rejection already uses. The retry policy then retries once
with the next control, and later calls use that control without a 400. An
unrelated 400 does not change the memo.

The attempt metadata records the effort actually sent. `assistant.usage`
therefore has no `effort` after the `think: false` fallback.

**Memo key.** The key is `serverKind` plus the provider's normalized base URL
(scheme, host, port and path, without a trailing slash). Spec 06 §5.5 says
the rejection is remembered "so later calls to that server send
`think: false`", which ties the memo to a server rather than to a provider
name. With this key, two provider entries that point at the same server share
what was learned. The server kind keeps unrelated control families apart.
A different port, which is a different server, still tries the first control.

## Effective sampling

`sessionConfiguration.effectiveSampling {temperature?, effort?, think?}` is a
schema field of the create and resume results. Create and resume bind the
root model and open a `ProviderTurn` with the session's converter. They run
the same resolution and `FinalizeWireBody` mapping as the next root
`turnStart` request, then read the sampling members from the body. No request
is sent. The fields are set as follows:

- `temperature` and `effort` are the values that request sends. `effort` is
  `"none"` on `ollama`.
- `think` is `false` when the body sends `think: false` or
  `chat_template_kwargs`.
- An absent field means that the request does not send it.

The resolved effort includes the client default. For example, a hosted
`gpt-5.2` reports `effort: "medium"` with no configured effort. An Anthropic
model reports what the P03.41 mapper sends, such as `temperature: 1` with
adaptive thinking.

The session's `reasoningEffort` now reaches root turns. Subagent turns keep
their own resolution.

## Scope

- The Responses rows (P08.01) and Gemini rows (P08.11) of `effectiveSampling`
  are later slices. Those routes omit the field for now.
- `effortPolicy` resolution at `turnStart` is part of P13.01.
- `effortIgnored` detection (06 §15.2), which flags a model that keeps
  thinking after thinking-off was sent, arrives with P08.39 (local-server
  checks), together with its test.
- `service.agent.temperature` is applied only on the Chat route.

## Open question

The following choices are interim until
[#729](https://github.com/intergalactive/galaxy/issues/729) is resolved:

1. `temperature: 1` is sent only on hosted `openai` and `azure` models that
   require it, and only when a temperature is configured.
2. A numeric `temperature` already on the canonical body counts as explicitly
   configured.
3. The session `reasoningEffort` reaches root turns; subagent turns keep their
   own resolution.
4. A warm resume accepts and replaces `samplingSeed`.
5. Responses and Gemini routes omit `effectiveSampling` until their slices.
6. The thinking budget comes from the policy's `clientOptions.thinkingBudget`.
7. On a model with no effort levels, effort `none` resolves to no effort, so
   its thinking budget still applies.
8. `service.agent.temperature` is applied only on the Chat route.

## Consequences

- The thinking-off retry uses the existing request-shape recovery path, so it
  needs no new retry state.
- Unit tests pin the Chat body for each branch. The existing request goldens
  are unchanged.
- Session descriptors parse their JSON with an explicit depth limit,
  `Limits.MaxJsonNestingDepth + 4`. The opaque-JSON guard no longer needs
  suppressions for them.
