# ADR-0212: Run SDK custom tools in the .NET SDK

- **Status:** Accepted
- **Date:** 2026-12-30
- Slice: P03.91

The .NET SDK now declares custom tools and runs their handlers. It builds on
the runtime's external tool round trip (ADR-0208) and the SDK event channel.
The design follows 16 §11.2 and the .NET surface in 16 §13c.

## Declaration

`SessionConfig.Tools` changes from raw JSON objects to
`IReadOnlyList<AIFunctionDeclaration>` from `Microsoft.Extensions.AI`. The
SDK projects each entry onto the runtime's tool declaration: `name`,
`description` (empty when absent), the optional `title`, `parameters` from
`JsonSchema`, the declaration flags, and `hasHandler`. `hasHandler` is true
exactly when the entry is an `AIFunction`, so a plain declaration stays
routable to another owner. Flags come from `AdditionalProperties` under the
keys `is_override`, `skip_permission`, `is_terminal`, `idempotent`, `defer`,
`metadata` and `namespace`. A value may be a CLR value or a `JsonElement` of
the right kind. `defer` accepts only `auto` and `never`, `metadata` must be
an object, and a namespace needs a 1–64 character tool-style name. Names must
match `^[a-zA-Z0-9_-]+$` and be unique. A violation is an
`ArgumentException` that names the `Tools` parameter, raised when the
configuration is captured.

`GalaxyTool.DefineTool(Delegate, GalaxyToolOptions?, AIFunctionFactoryOptions?)`
wraps `AIFunctionFactory.Create`. A `ToolInvocation` parameter binds from the
invocation context and is excluded from the schema. A caller's own
`ConfigureParameterBinding` still handles every other parameter. The factory's
result marshaller passes the handler's value through unchanged, so the SDK
can normalize it. Options merge into `AdditionalProperties`, and the tool is
validated when it is defined.

The client registers a session's handlers before it sends `session.create`,
inside the creation lock. A request that the runtime routes before the create
reply is therefore served. Handlers do not survive a client restart.

`GalaxySession.SetToolsAsync` sends `session.tools.set` through the optional
`session.tools` feature. Following 16 §9.3, calls on one session are
serialized through a queue, and the local handlers are replaced only after the
request succeeds. Until then, a request for an old tool runs the old handler.
If the request fails, the old handlers stay. The method carries
`[Experimental("GALAXY0001")]` (16 §12.3), because the schema marks
`session.tools.set` experimental. On netstandard2.0 the SDK compiles the
portable copy of `ExperimentalAttribute` from `Galaxy.Contracts`.

Cancellation depends on whether the request was sent:

- **Before it is sent** (while queued behind another call), the call throws
  `OperationCanceledException`. Nothing reaches the runtime, and the handlers
  do not change.
- **After it is sent**, the SDK forwards `$/cancelRequest` and still waits for
  the runtime's reply. A success swaps the handlers and completes the call,
  because the runtime applied the set. An error keeps the old handlers and
  throws. The SDK and the runtime therefore never disagree about an
  acknowledged set.

The SDK sends `session.tools.set` with no client-side timeout. A timeout
would leave the outcome unknown: the runtime may already have applied the
set while the SDK keeps the old handlers. The caller's token still ends the
wait through `$/cancelRequest`, and the reply decides the swap. A disconnect
ends the call with an unknown outcome, and the handlers do not change.

The runtime may request a newly added tool before its `session.tools.set`
reply arrives. The SDK therefore keeps the in-flight set as a pending map.
A request for a name that the current handlers lack but the pending map has
is accepted and parked until the set's outcome is known:

- On success, the call runs the new handler.
- On failure, cancellation or an unknown outcome, the call is answered with
  the error "The tool is not available because the session tool set was not
  applied." The runtime reports it as a failed tool (S08-010), and the turn
  continues instead of waiting with no timeout (08 §7.5).

The current handlers still win for names they hold, so no handler is
replaced before the reply, as 16 §9.3 requires.

A disconnected session throws `InvalidOperationException`, and a runtime
without the feature gives `FeatureUnavailableException`.

## Invocation

The SDK claims `external_tool.requested` under the session's event gate, in
event order. It ignores the event when `hasHandler` is false, when no local
handler has that name, or when the same `requestId` is running or has
finished. The SDK remembers the last 4,096 finished request IDs per session,
oldest evicted first, so a redelivered request does not run a side-effecting
handler again. A
claim starts the handler on the thread pool with `Activity.Current` cleared,
and the events consumer also clears it before it delivers to subscribers. So
neither handlers nor `On<T>` subscribers inherit the trace of the code that
started the client.

`external_tool.completed` marks a running call as finished under the gate,
when the event is enqueued, and then cancels its token. Before answering, the
SDK checks only the mark and disconnection. The mark always precedes the token
cancellation, so a handler that finishes after the completion event sends
nothing, even if it ignores its token.

`ToolInvocation` carries the session, request and tool call IDs, the tool
name, the raw arguments, trace context, the agent ID from the event envelope,
and the cancellation token. For an overriding `tool_search_tool`, the SDK
first calls `session.tools.getCurrentMetadata` and exposes its `tools` as
`AvailableTools`. A failure leaves it null. For an overriding `apply_patch`
whose schema is `type: "string"`, the handler gets one `input` argument with
the raw string, or with `arguments.input` when the runtime sent an object.

The result is normalized before the answer:

| Handler result | Answer |
| --- | --- |
| `null`, or a JSON null | `""` |
| string, or a JSON string | the string |
| a JSON object that is a valid result object | the object |
| `ToolResultObject` | the object, with its `resultType` validated |
| `AIContent` or a sequence of it | `TextContent` text, and other content as JSON text, joined with `\n`; `DataContent` becomes a binary result (`image` for `image/*`, otherwise `resource`) |
| anything else | `{textResultForLlm: <JSON text>, resultType: "success"}` |

A thrown exception answers with `error` set to the message, or `"Error"` when
the message is empty. The SDK logs handler failures unless the call was
cancelled.

If delivery of a result fails, the SDK sends the delivery failure as an error,
once. If delivery of an error fails, it retries once with the delivery
failure's message. Any further failure is logged and swallowed.

`ToolResultObject.FromMcpCallToolResult` maps an MCP `CallToolResult`. It
joins text blocks and resource text, makes image blocks `image` binaries and
resource blobs `resource` binaries, and turns `isError` into `failure`.

`BuiltInTools.Isolated` lists the built-ins that touch no host state outside
the session. Client `DefaultAvailableTools`, `Providers` and `Models` were
already applied at create, with the session's value winning; this slice adds
tests for that.

## Conformance

The .NET driver turns each `tools` entry into a declaration. An entry with a
`handler` behavior becomes a `DefineTool` function whose schema is the entry's
`parameters`; any other entry becomes a plain declaration. The driver adds
`session.setTools` and a `defineTool` op that returns the projected
declaration. Scenario `callbacks-002` covers declaration before create,
deduplication, abort on completion, null normalization and `setTools`.
The ordering of `setTools`, cancellation after send, requests parked on an
in-flight set, and redelivery after an answer are covered by `SdkCustomToolTests`.

The [async-discipline suppressions](../../test/Galaxy.Architecture.Tests/async-discipline-suppressions.txt)
gain reviewed entries for `SetToolsAsync` and the tool dispatcher. Each
flagged task is awaited inside a try region; the analyzer cannot follow the
handler, claim and delivery-retry paths.

## Interim choices

These choices are **interim** until the spec owner decides them:

- **`defineTool` op.** The driver registers `defineTool`, but the scenario
  schema and the 16 §12.6 op table do not list it. Scenarios therefore do not
  use it yet; a driver test exercises it.
- **Resume.** The SDK has no resume API yet. Resupplied parameters carry the
  declarations, but no handlers are installed on resume.
- **Isolated names.** `BuiltInTools.Isolated` holds bare names, for use with
  `ToolSet.AddBuiltIn`.
- **`AvailableTools` shape.** It holds the raw `getCurrentMetadata` entries.
- **Empty messages.** The fallback is always `"Error"`, without a type name.
- **`title`.** The `title` key in `AdditionalProperties` maps to the
  declaration's `title`.
- **`apply_patch` input.** The string argument is named `input`.
- **Other values.** Non-result JSON objects and other values are wrapped as a
  `success` result with their JSON text.
- **Deduplication window.** 16 §11.2 describes deduplicating a request that
  is in flight, but 16 §14 says only the first invocation of a duplicate
  runs. The SDK takes the stricter reading and also drops a request ID that
  has finished, up to the 4,096 most recent per session. An older redelivery
  could run again
  ([intergalactive/galaxy#744](https://github.com/intergalactive/galaxy/issues/744)).
