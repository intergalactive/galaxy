# ADR-0181: Reuse the PR OS Coverage Verifier

- **Status:** Accepted
- **Date:** 2026-12-28

## Context

The required OS coverage job checks the matrix TRX files. It used to build
the same Release verifier that the Linux x64 product leg already compiled.
On 14 green product PR runs, the verification step took a median eight
seconds on the gate's tail, including this second build.
[The timing sample](https://github.com/intergalactive/galaxy/issues/433#issuecomment-8147024358)
separates that work from runner queue and artifact transfer.

## Decision

On product PRs, transfer the Linux x64 solution's Release verifier output
to the OS coverage job as a short-lived artifact scoped to the workflow
attempt. Run the verifier with the pinned SDK and the same TRX and selected
OS arguments. If the transfer is skipped, fails, or lacks the required
files, build and run the verifier from the checkout as before. Once the
downloaded verifier runs, its result is final; a coverage failure does not
trigger fallback.

Do not reuse across attempts or workflows. Main, merge queue, release, and
dispatch keep the source invocation. The `gate` dependencies and acceptance
rules, OS coverage requirements, and TRX artifacts do not change.

## Alternatives Considered

Keeping the second compilation avoids an artifact round trip but puts all
its cost on the gate tail. A shared build cache adds invalidation and trust
concerns for a tool that can be transferred from the same run instead.

## Consequences

Expect about five to seven seconds less on the product PR gate path when
reuse succeeds; verify with hosted timing rather than assuming the saving.
Fallback preserves behavior on failed Linux legs or partial reruns and
during artifact service failures. To roll back, remove the verifier
transfer and use the source invocation unconditionally.
