# ADR-0143: Share compatible test build graphs

- **Status:** Accepted
- **Date:** 2026-12-25

## Context

[Issue #433](https://github.com/intergalactive/galaxy/issues/433) identifies
separate fixture builds and clean-build tests as major CI costs. The catalog
parity test's standalone JIT build rebuilds dependencies that are already in
the portable Release test graph.

## Decision

Stage the portable Release JIT SeamHost from the Architecture test build
graph. Do not link it into the test assembly. Other test configurations
still build the JIT host in test-local artifacts. Independently publish
SeamHost with full-trim NativeAOT to fresh artifacts in the test, and retain
all output comparisons and native diagnostic checks.

## Consequences

This avoids rebuilding the portable dependency graph during test execution.
The enclosing build still builds SeamHost, even when a later test filter
excludes parity. Native images, mutable test state, and clean-pair artifacts
are not shared.

Leave the clean pairs and clock fixture builds unchanged. Trials grouping the
runtime and CLI for each Base clean build (288 s vs. 239 s) and the two hooked
Debug clock roots (151 s vs. 122 s) were slower in local samples. Staging the
replay JIT host was also slower in the sample (159 s vs. 140 s), so it remains
unchanged. The schema clean pair retains its private SDK and no-nested-restore
proof, and the generated lifecycle probe still builds and publishes its own
sources.
