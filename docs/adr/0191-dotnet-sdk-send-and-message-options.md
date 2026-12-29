# ADR-0191: Send messages through the .NET SDK

- **Status:** Accepted
- **Date:** 2026-12-29

## Context

The public .NET SDK needs typed single-message submission. `session.send`
already has separate admission and processing boundaries (spec 02 §8.1;
[ADR-0187](0187-send-rpcs-and-request-goldens.md)). `MessageOptions` maps the
SDK surface in spec 16 §9.1 to that RPC.

## Decision

- Both `GalaxySession.SendAsync` overloads send exactly one request on the
  session's connection and return its `messageId`. By default this is
  admission, not consumption. The SDK neither waits for an event nor retries
  when the conversation is silent. `Wait: true` delegates processing completion
  to the runtime's existing `wait` control. Spec 16 §9.1 sets no processing
  deadline; the 60-second default in §9.2 is for `sendAndWait`. For
  `SendAsync` with `Wait: true`, there is no SDK timer. Caller cancellation
  sends `$/cancelRequest` and waits for the runtime's reply (spec 16 §5.1).
  There is no change to batch controls or null-as-enqueue handling on the
  runtime; null `Mode` is omitted by the SDK.
- Use the generated `SendAttachment` union and RPC codec. Do not expose
  internal `source` in `MessageOptions`; omit runtime-owned `taggedFilesEntry`
  from outbound file and directory attachments without changing caller data.
  Leave file attachments as path references at admission rather than reading
  the SDK host's filesystem.
- Wrap object-valued `ResponseSchema` as the strict JSON Schema response format
  named `response`. Send it through stable `session.send` with
  `galaxyWrappedResponseSchema: true` on the JSON-RPC envelope, outside `params`.
  The marker leaves the closed `session.send` params unchanged and does not
  require experimental mode. Without the marker, `jsonSchema` remains bare,
  even on the same connection. The SDK requires the connection to advertise
  `sendResponseSchemaEnvelope` in `connect.result.features`; otherwise it
  fails locally rather than sending or falling back. Both the SDK and the
  runtime reject wrapped Boolean schemas: Anthropic requires an object schema.
  The format applies through tool iterations. Reject `immediate` and
  `interrupt` locally when a response schema is supplied.
- Fill each unset trace field from the current W3C `Activity`. Preserve explicit
  values and do not send a hierarchical activity ID as a W3C trace header.
- Supported local file images (PNG, JPEG, WebP and GIF) use the existing
  authorized, bounded runtime staging path and are forwarded as base64 without
  resizing. Recognized unsupported image extensions keep their path reference
  and get the localized omission note without reading bytes. Omission-only
  paths have their own bounded stat allowance and do not consume supported
  image staging slots. Other paths, including remote paths that cannot be
  read, remain references.

## Scope

[Decision #660](https://github.com/intergalactive/galaxy/issues/660) assigns
production **tool-result** image resizing to P08.05; it does not explicitly
settle SDK file images. This slice also defers file image resizing to the
shared attachment backend in P08.05 rather than adding an SDK decoder or
resizer. Existing image staging limits and non-vision fallback still apply.
`sendAndWait` is separate from this API.
