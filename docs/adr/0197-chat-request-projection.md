# ADR-0197: Project Chat Completions requests without changing history

- **Status:** Accepted
- **Date:** 2026-12-29

## Context

P03.128 implements the Chat Completions request rules in spec 06 §6.1 and
the relocated-image layout in spec 18 §6.7. Chat wire requests cannot
contain runtime metadata. Some targets also cannot read images or tool-search
references in tool results. The durable conversation must still carry those
parts for replay and for other providers.

## Decision

- Select the adapter after resolving the provider wire and model policy. Use
  one system message by default. Explicit model support can enable multiple
  system messages, images inside tool results, or native Claude tool-search
  references. A chat attempt without a stream reader still fails before
  dispatch; live chat reduction and reply rendering are separate work.
- Filter runtime fields at request, message, content-part, and tool metadata
  boundaries. Do not traverse caller schemas or tool arguments. Replay
  assistant reasoning as `reasoning_content`. Leave deferred tools off the
  wire and apply no new request-size cap.
- On text-only tool-result wires, keep result text in place and put each
  image in its own user message after the complete tool-result run. Use the
  recorded screenshot marker, otherwise the description or the generic
  lead-in, including when replacing an image at the request cap. Vision
  requests keep valid HTTPS images; unsupported external URLs become an
  omission notice. Fall back to the catalog strings for unreadable
  reference-only results. Ordinary empty tool results retain empty text.
- Carry the projected comparison request and each relocated image's
  `(resultIndex, imageIndex)` alongside the attempt. Assign source image
  ordinals before request shaping so dropping or resizing one image does not
  renumber the others. The replay matcher uses these coordinates for chat,
  including on upload repeats; neither the wire JSON nor durable history
  contains them. Other wires continue to compare canonical history.

## Consequences

Request conversion can be tested independently of live chat responses. A
model change can reproject history without losing native result parts, and
replay can distinguish a relocated tool image from an ordinary attachment
with the same lead-in.
