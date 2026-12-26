# ADR-0143: Keep catalog parity builds isolated

- **Status:** Accepted
- **Date:** 2026-12-25

## Context

[Issue #433](https://github.com/intergalactive/galaxy/issues/433) identifies
separate fixture builds and clean-build tests as major CI costs. The catalog
parity test's standalone JIT build rebuilds dependencies that are already in
the portable Release test graph.

## Decision

Build the JIT SeamHost in fresh, test-local artifacts on every parity run,
including when the test assembly itself was not rebuilt. Independently
publish SeamHost with full-trim NativeAOT into a different fresh artifact
root and retain all comparisons and native diagnostic checks.

Do not stage the JIT host from the enclosing test build. A staged DLL can
survive a no-build test run or a build that skips project references. File
existence does not establish that its source and transitive inputs match the
fresh native publish. Inherited MSBuild properties can also change the
managed baseline, and a recursive stage copy can copy its previous output
when projects share an output directory.

## Consequences

The test pays for both builds. The staged-host trial was faster locally
(191–236 s vs. 338 s), but the saving did not justify weakening the proof.
Reconsider reuse only when the current inputs and isolated build profile
can be verified.

Leave the clean pairs and clock fixture builds unchanged. Trials grouping the
runtime and CLI for each Base clean build (288 s vs. 239 s) and the two hooked
Debug clock roots (151 s vs. 122 s) were slower in local samples. Staging the
replay JIT host was also slower in the sample (159 s vs. 140 s), so it remains
unchanged. The schema clean pair retains its private SDK and no-nested-restore
proof, and the generated lifecycle probe still builds and publishes its own
sources.
