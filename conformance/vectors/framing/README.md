# Byte-stream framing vectors (v1)

`vectors.json` contains transport-only cases for shared use by the .NET, Python
and TypeScript SDKs. For every byte field (`body` or `wire`), encode the JSON
string as UTF-8 verbatim, or decode its corresponding `*Hex` field into bytes.
Do not normalize line ends, escapes or BOMs. `decode` lists the frames in
order; after providing all input and signaling EOF, expect the given terminal
state. `fatal` is reported once, and no further frames can be read. If present,
`message` is the exact error text. Payload validation is separate: for example,
the invalid UTF-8 NDJSON row is still a delimited frame. Optional `rpcError`
fields specify the JSON-RPC error code once a delimited body is classified.

The Content-Length body-limit vectors exercise the runtime's read policy, not
the SDK's. They supply only headers: the over-limit case fails immediately,
whereas at the exact limit the header succeeds and only the missing body
causes the EOF fault. This checks the boundary without a 256 MiB fixture.

`encode` provides a body and the exact expected wire bytes. The encoding
defaults to `json`; `msgpack` is valid for Content-Length only.

`rpcEcho` provides a request body to frame verbatim and the raw `id` token
expected in the reply. Do not normalize the input with a JSON writer before
sending it.

`rpcClassification` applies in both framings and directions. A row expects a
null-ID `rpcError`, or a dispatched request with the indicated `replyId`. A
pending outbound call with ID `1` must remain pending throughout these rows.
