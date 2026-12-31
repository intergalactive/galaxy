# ADR-0216: SDK sendAndWait, structured output and the p03-sdk-tool checkpoint

- **Status:** Accepted
- **Date:** 2026-12-30
- Slice: P03.93

The .NET SDK now offers `GalaxySession.SendAndWaitAsync`, which sends one
message and waits until its run settles (16 §9.2). An experimental
`SendAndWaitAsync<TResult>` returns structured output (16 §19b). The checkpoint
`p03-sdk-tool` runs an SDK custom tool (ADR-0212) through `sendAndWait`
offline, both in process and through the .NET conformance driver and the real
runtime.

## Context

The runtime already answers `session.sendAndWait`, and the SDK already had
the pieces it needs:

- the `UseServerSendAndWait` feature check;
- the S16-012 timeout error;
- the default timeout;
- session waits;
- the message-send parameters (ADR-0212 and earlier).

It lacked the public method, the fallback for peers without the RPC, the
completion drain, structured output and the S16-013, S16-014 and S16-023
errors.

## Decision

### Two paths

`SendAndWaitAsync(prompt | MessageOptions, timeout?, cancellationToken)`
returns the message's final root `assistant.message`, or `null` when the run
ends without one.

- **Path A (server completion).** When the runtime advertises `sendAndWait`,
  the SDK calls `session.sendAndWait`. It registers a drain tracker before sending.
  The call's deadline owns the tracker and any path B observer, and disposes
  them when the call ends, including after a fallback.
  When a reply or error carries `completionEventId`, the call returns or throws
  only after that event has been dispatched to every subscriber, so an
  `On(...)` handler always sees the completion event before the caller
  resumes. A reply with `aborted: true` throws `GalaxyRunAbortedException`
  (S16-013).
- **Path B (client correlation).** Without the feature, or after the runtime
  answers -32601, the SDK registers its observer *before* `session.send`, then
  correlates on the returned `messageId`. It keeps the last root
  `assistant.message` whose `originatingMessageId` matches. Subagent messages
  (`agentId` set) never complete the wait. The wait ends on the matching
  `session.idle`, where an aborted idle throws S16-013 and an autopilot-mode
  idle is ignored. It also ends on `session.error`, which throws
  `GalaxySessionException`, or on `session.autopilot_stopped` for this
  request. A stop with reason `error` throws the base `GalaxyError` with
  S16-014, and a stop with reason `aborted` throws S16-013.
- Only a -32601 from path A marks the connection as lacking the RPC. The
  first call falls back within its remaining timeout; later calls from any
  session on that connection go straight to path B. Reconnecting negotiates
  the feature anew.

### Timeout and cancellation

One deadline from the injected `TimeProvider` bounds the whole call, including
the fallback, the send and the drain. When it fires, the SDK throws S16-012.
It sends `$/cancelRequest` only for a still-pending path A RPC and ignores a
late result for that waiter. A path A drain or a path B wait is cancelled
locally only. The SDK never sends `session.abort` on timeout or cancellation
(16 §9.2). Caller cancellation throws `OperationCanceledException`.

### Disconnection

If the connection closes or the session disconnects while the path A call,
the path B `session.send` acknowledgement, the completion drain or the path B
wait is pending, the call throws S16-015, or S16-016 for a structured wait
(16 §10.3). This covers `ForceStopAsync`. The SDK waits on the RPC call and the
session wait together, and maps a transport failure to the disconnected error
when the RPC has terminated or the session has disconnected. Runtime error
replies (`GalaxyRpcException`) and caller cancellation keep their own errors.
Every session wait's completion is observed, even when no caller awaits it.
Path A awaits the completion drain itself, not only its end, so a drain that
the disconnect faults surfaces S16-015/016 instead of returning the reply. A
drain requested after the disconnect fails at once rather than waiting for an
event that can no longer arrive. Both paths check for a published session
disconnect or terminal connection state before returning success, even if the
tracker has not yet faulted. Terminal connection state includes reader
termination, a claimed close, observed process exit, and the stop fence.
The check does not discard queued subscriber callbacks on transport loss.
This covers path A replies with or without a completion event ID,
path B completion by live or buffered events, and path B after RPC fallback.
Wait registration also checks that state before starting the fallback send.
`SendAsync` checks it before returning a message ID and uses its existing
disconnected-session error.

### Structured output

`[Experimental("GALAXY0001")] SendAndWaitAsync<TResult>(…, serializerOptions?)`
derives a strict JSON schema from `TResult`, using
`AIJsonUtilities.CreateJsonSchema` with every property required and
additional properties disallowed. It sends the schema as
`responseFormat.jsonSchema` named `response` with `strict: true`
(16 §19b, 16 §12.3). The SDK parses the final message's content and
validates it against the generated schema, including required properties,
nested constraints, enums and disallowed additional properties. It then
deserializes with the same serializer options and rejects `null`. The SDK
checks the published disconnect state again after successful conversion. Parse,
validation and conversion failures throw `StructuredOutputException`
(S16-023) with `RawContent` and `Problems`; nothing is retried.

A normally completed structured run without a qualifying root assistant
message throws S16-023 with no raw content and the first problem
`the run completed without a qualifying assistant message`. An aborted run
still throws S16-013, and an unstructured call can return `null`.

A typed schema combined with `MessageOptions.ResponseSchema`, or any schema
combined with immediate delivery, throws `ArgumentException` for `options`
before sending. These argument descriptions are not catalog messages.

### Messages

S16-013 (`GalaxyRunAbortedException`), S16-014 (`GalaxyError`) and S16-023
(`StructuredOutputException`) come from the string catalog with their exact
texts from 19. S16-012 was already in the catalog.

### Conformance

The .NET driver gains the op `session.sendAndWait` and the error kinds
`aborted` and `structuredOutput`. The runtime scenario
`replay-003` (tag `p03-sdk-tool`) runs one turn from the recording
`external-tool-anthropic.galaxy-replay.yaml`:

1. the model calls `lookup_weather`;
2. the SDK handler answers once;
3. the follow-up request replays the final text.

The handler's second step throws, so a second invocation fails the scenario.
The scenario's event golden `p03-sdk-tool.events.golden.json` is shared with
the in-process Base test, which answers the tool only after its request
arrives on the RPC peer. It also checks both provider requests against
`external-tool.requests.golden.json` and asserts zero outbound connections and
zero DNS lookups. The recording is kept byte-identical under `recordings/p03/`
and `conformance/recordings/`.

### CI: checkpoint facts, not a new job

The slice names a required job `p03-sdk-tool`. CI compute is scarce
(#433), so the checkpoint adds no runner jobs. `ci/checkpoint_p02.py` gains
`P03_SDK_TOOL_CASES`, which holds these cases:

- `Galaxy.Base.Tests`: `Protocol.SendRpcTests.SdkToolTurnMatchesBothRequestGoldensOffline`;
- `Galaxy.Conformance.Tests`:
  - `RuntimeTierIntegrationTests.SdkToolRunsThroughTheDotnetDriverAndRealRuntime`;
  - `RuntimeTierIntegrationTests.SdkToolFailsTheScenarioWhenTheToolResultChanges`.

The cases are united into the `checkpoint-p02` facts. Every product RID job
(Linux, macOS and Windows) already runs these assemblies. The collector
extracts exactly one passing result for each case from the existing TRX
files. The required `gate` then verifies the evidence of every expected RID,
so a failing or missing case fails `gate`. This matches the way `p03-a0` and `p03-a`
are wired; the `p03-sdk-tool` cases are a separate set beside theirs.

## Issue resolutions

- **#764:** The owner decisions on missing structured responses, validation,
  connection-scoped fallback, argument errors and timeouts are recorded above.
- **#767:** Live canonical history stamps `outputTokens` on a turn with
  usage. Replay formerly matched against that value and missed the follow-up
  request after a tool call. Replay now ignores the same runtime-only fields
  as the model-visible projection (`apiCallId`, `outputTokens`,
  `truncatorLatestUserPrompt`, `synthetic`, `galaxyInterruptedSeparator`),
  from one shared list in `Galaxy.Base`. The checkpoint recording retains
  usage on both turns and verifies the follow-up match.

## Alternatives Considered

- **A dedicated `p03-sdk-tool` job on each OS.** Rejected because of compute
  scarcity (#433). The facts mechanism gives the same per-OS and per-RID proof
  from runs CI already pays for.
- **Path B only.** Rejected because it cannot guarantee that the completion
  event reaches subscribers before the caller resumes, which path A's drain
  does.
- **Aborting the run on timeout.** Rejected because 16 §9.2 defines the
  timeout as a bound on the wait only.

## Consequences

- SDK callers get a one-call turn with exact errors and an opt-in typed
  result. The typed result stays experimental under `GALAXY0001`.
- The checkpoint costs three extra test cases inside existing jobs.
