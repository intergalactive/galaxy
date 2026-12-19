# Inspect a Galaxy runtime

These stable server-scoped JSON-RPC methods do not require a session.

| Method | Parameters | Result |
| --- | --- | --- |
| `ping` | `{ "message": "hi" }` (the message is optional) | `message`, `timestamp`, `protocolVersion`. The reply message is `pong` for an omitted or empty message and `pong: hi` for `"hi"`. The timestamp is RFC 3339 UTC. |
| `status.get` | `{}` | `version` identifies the running build; `protocolVersion` identifies the wire protocol. |
| `runtime.getSchema` | `{ "name": "api" }` | `name`, `digest`, `schema`. The selector must be `api`, `session-events`, `lifecycle-diagnostics`, or `bundle`. Other names, including `remote`, return `-32602` (invalid params). |

`schema` is a JSON object included as the exact embedded document, not a
string. To verify `digest`, hash the UTF-8 bytes of that value as they appear
in the response, without reformatting, and prepend `sha256:` to the lowercase
hex digest.

## Shut down an owned runtime

`runtime.shutdown` accepts `{}` or `{ "force": true }` and returns `{}` after
cleanup. Outside a daemon, `force` has no effect. During shutdown preparation
`status.get` still works, but `ping` returns `-32000` (`SERVER_SHUTTING_DOWN`).
Concurrent calls share cleanup; a failed shutdown can be retried.

An in-process runtime does not exit the embedding process. After receiving the
reply, the embedder closes its connections and releases the host.
