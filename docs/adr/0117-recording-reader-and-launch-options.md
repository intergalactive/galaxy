# ADR-0117: Recording reader and launch options

- **Status:** Accepted
- **Date:** 2026-12-24

## Context

Both standalone and embedded hosts must validate a recording before touching
runtime state. The standalone wrapper used to pass serialized arguments to
the embedded startup path, which then parsed them again. Doing that for
recordings would read and decode the file twice.

## Decision

Read format 1 with the [shared YAML recordings profile](0101-shared-yaml-reader-and-profiles.md).
Enforce the 64 MiB cap before allocating the read buffer. Recordings have no
separate scalar limit, so use the file cap for both individual and total
decoded scalar bytes. Convert the YAML
tree to typed immutable records and arrays, preserving file order and
grouping model rows by id without discarding duplicates. Preserve response
formats as immutable JSON with ordered keys and canonical decimal values.
Before interpreting or ignoring fields, compare decoded keys ordinally within
each mapping, including mappings under unknown fields and sequences. Reject
duplicates with S01-069 at the second key's line; quoting does not distinguish
keys, and separate mappings may reuse them.

The wrapper passes the validated configuration and its index to the shared
host startup path. An embedded host starting with arguments builds its own
index once. The parsed recording remains a snapshot even if the file changes.
`record` validates an existing recording, while `rerecord` checks only the
directory. Both modes are unsupported after validation until capture is
available. Replay can be combined with offline mode.

The .NET client translates `Testing.Replay` to launch arguments after other
configuration flags for its existing owned transports, stdio and TCP. It
adds no environment or session settings. The constructor rejects `Testing`
for URI attachments and requires the recording path to be absolute and
representable as UTF-8. This change does not add connection kinds.

## Consequences

Launch validation does not create a recording or write to the data directory.
This change does not match requests or capture replies. See
[intergalactive/galaxy#412](https://github.com/intergalactive/galaxy/issues/412)
for the launch-error precedence and duplicate-key decision.
