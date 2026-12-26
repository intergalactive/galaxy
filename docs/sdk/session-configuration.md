# Configure a .NET SDK session

`SessionConfig` describes the initial model, optional session ID, tool
declarations and policy, system message, working directory, event delivery,
and optional whole-session provider. `AvailableTools` must be supplied;
an empty list explicitly allows no tools. `ExcludedTools` takes precedence
over the allowlist. `Tools` contains JSON objects in the runtime's tool
declaration format.

`SystemMessageConfig` appends to the default system message unless `Mode`
is `Replace`. Replacement requires `Content`; an empty string deliberately
replaces the entire system message with empty text. `Streaming` is unset by
default, and `IncludeSubAgentStreamingEvents` defaults to true. `OnEvent`
is a local subscriber and never goes over the wire.

`ProviderConfig` supports endpoint, static credentials or an API key
command, headers, behavior model ID, wire model name, token limits, and
`Azure.ApiVersion`. Validation does not contact the endpoint or run the
command. Provider support depends on the runtime. Treat credentials in
session configuration as secrets; do not log or persist them.

These options prepare the request and the in-memory snapshot; they do not
start a session by themselves.
