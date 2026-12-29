# Configure a .NET SDK session

`SessionConfig` describes the initial model, optional session ID, tool
declarations and policy, system message, working directory, event delivery,
and optional whole-session provider. Set `AvailableTools` on the session or
`DefaultAvailableTools` on the client; an empty list explicitly allows no tools.
Use `ToolSet` to add source-qualified patterns, or write the strings directly:
`builtin:*`, `mcp:*`, and `custom:*` are supported, but bare `*` is not.
`ExcludedTools` takes precedence
over the allowlist. `Tools` contains JSON objects in the runtime's tool
declaration format.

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
