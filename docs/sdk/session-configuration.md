# Configure a .NET SDK session

`SessionConfig` describes the initial model, optional session ID, tool
declarations and policy, system message, working directory, event delivery,
and optional whole-session provider. Set `AvailableTools` on the session or
`DefaultAvailableTools` on the client; an empty list explicitly allows no tools.
Use `ToolSet` to add source-qualified patterns, or write the strings directly:
`builtin:*`, `mcp:*`, and `custom:*` are supported, but bare `*` is not.
`ExcludedTools` takes precedence
over the allowlist.

`Tools` takes `Microsoft.Extensions.AI` declarations. A plain
`AIFunctionDeclaration` is declared with `hasHandler: false`, so the runtime
routes its calls elsewhere. An `AIFunction` is declared with
`hasHandler: true`, and the SDK runs it when the session reports
`external_tool.requested`. Use `GalaxyTool.DefineTool(handler, options)` to
build one from a delegate. A `ToolInvocation` parameter receives the session
ID, request ID, tool call ID, raw arguments, trace context and a cancellation
token, and is left out of the schema. `GalaxyToolOptions` sets the name,
description, `title` and the declaration flags `OverridesBuiltInTool`,
`SkipPermission`, `IsTerminal`, `Idempotent`, `Defer`, `Metadata` and
`Namespace`. Tool names must match `^[a-zA-Z0-9_-]+$` and be unique.

The SDK registers a session's handlers before it sends `session.create`. It
runs each request ID once, ignoring redeliveries of the last 4,096 finished
request IDs, cancels the handler's token when
`external_tool.completed` arrives, and then sends no answer. Otherwise it
answers with `session.tools.handlePendingToolCall`. A `null` result becomes
`""`, a string is sent as is, a `ToolResultObject` keeps its result type, and
`AIContent` text and data map to `textResultForLlm` and
`binaryResultsForLlm`. Other values are serialized to JSON text. A thrown
exception sends its message as the error (`"Error"` if the message is empty).
`ToolResultObject.FromMcpCallToolResult` converts an MCP `CallToolResult`.
`GalaxySession.SetToolsAsync` replaces the session's tools. It is
experimental (`GALAXY0001`) and needs the runtime's `session.tools` feature.
Calls run one at a time, and the local handlers change only after the
runtime accepts the new set. Once the request is sent, cancellation is
forwarded to the runtime, but the SDK still waits for its reply; the call
has no client-side timeout. A request for a newly added tool that arrives
before the reply waits for it. It runs the new handler if the set succeeds
and is answered with an error otherwise. `BuiltInTools.Isolated`
lists the built-ins that touch no host state outside the session.

`SystemMessageConfig` appends to the default system message unless `Mode`
is `Replace`. Set either `Content` for text or `ContentBlocks` for an
ordered list of JSON blocks; replacement requires one of them. An empty
string deliberately replaces the entire system message with empty text.
`Streaming` is unset by default, and `IncludeSubAgentStreamingEvents`
defaults to true. `OnEvent` is a local subscriber and never goes over the
wire.

`ProviderConfig` supports endpoint, static credentials or an API key
command, headers, behavior model ID, wire model name, token limits, and
`Azure.ApiVersion`. Supplying a provider requires a non-blank
`SessionConfig.Model`, independent of `ProviderConfig.ModelId`. Validation
does not contact the endpoint or run the command. Provider support depends
on the runtime. Treat credentials in session configuration as secrets; do
not log or persist them.

Pass the configuration to `GalaxyClient.CreateSessionAsync` to start the
client if needed and create the session. If no ID was provided, the SDK
generates one before sending the request. The SDK subscribes `OnEvent`
before the request so it can receive `session.start` immediately.

The returned `GalaxySession` exposes the runtime's capabilities, effective
session configuration, permission-mode result, model state, and optional
`SessionDirectory`. The session directory is a state location, not the
working directory. Named providers and models may be set on the client as
defaults; setting `Provider`, `Providers`, or `Models` on the session
suppresses both defaults.
Without `GalaxyClientOptions.Experimental`, the SDK rejects experimental
fields before starting the runtime, including nested fields such as
`providers.modelId` inherited from client defaults.

## Send a message

Call `session.SendAsync("Summarize the changes")` or pass a
`MessageOptions` with a prompt, attachments, or turn settings. The returned
message ID normally means the runtime accepted the message, not that it has
processed it. Do not resend just because no reply has appeared. Use
`Wait = true` to wait for processing without a fixed SDK deadline, or
subscribe to session events for the reply. Pass a cancellation token to
request cancellation of a waiting call.

Omit `Mode` to enqueue, or choose `immediate` or `interrupt` for steering.
`ResponseSchema` must be a JSON object and applies to the whole turn, including
model calls after tools. It cannot be combined with either steering mode. It
uses `session.send` without experimental opt-in. If the connected runtime does
not advertise `sendResponseSchemaEnvelope`, the SDK throws
`FeatureUnavailableException` without sending the message. `ClientTurnId` is echoed on
`user.message` and forwarded to MCP servers during the turn, so use an opaque
value that contains no identifying data. Unset trace fields come from the
current W3C `Activity`.

Use the generated `SendAttachment` variants for attachments. File attachments
identify paths for the runtime, not the SDK host. The runtime forwards eligible
local PNG, JPEG, WebP, and GIF files without resizing.

## Send and wait for a reply

Use `session.SendAndWaitAsync(prompt)` to get the final root assistant message,
or `null` if the run finishes without one. The default timeout is 60 seconds
and limits the wait, not the run. A runtime that advertises `sendAndWait` can
deliver the completion event to local subscribers before the call returns.
Otherwise the SDK matches the reply to its `session.send` request using
session events.

`SendAndWaitAsync<TResult>` is experimental (`GALAXY0001`). It sends a
strict schema generated from `TResult`, validates the response against that
schema, and deserializes it with the same serializer options. It cannot be
combined with an explicit `MessageOptions.ResponseSchema` or steering mode.
A missing or invalid structured response throws `StructuredOutputException`
with `RawContent` and `Problems`, rather than retrying. An aborted run
throws `GalaxyRunAbortedException`.
