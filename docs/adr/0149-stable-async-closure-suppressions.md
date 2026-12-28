# ADR-0149: Stable Async-Discipline Closure Suppressions

- **Status:** Accepted
- **Date:** 2026-12-26

[ADR-0177](0177-stable-async-discipline-suppression-keys.md) updates the
site key format while retaining this ADR's closure fingerprints.

## Context

[ADR-0008](0008-executors-owned-tasks-and-async-discipline.md) requires
exact, justified async-discipline suppressions. The old closure key
included a generated type name whose suffix is numbered across the
assembly. An unrelated landing renumbered the `SessionQueue` closure and
broke main ([#552](https://github.com/intergalactive/galaxy/issues/552),
[#553](https://github.com/intergalactive/galaxy/issues/553)).

## Decision

Anchor a G# lambda suppression to the declaring type and full signature
of the named member that creates its delegate. Treat both capturing
closures and generated noncapturing lambda hosts as lambdas. Identify the
lambda by its function-pointer instruction's ordinal among lambda creation
instructions in that member's IL body. Map async and iterator state-machine
bodies back to their unique named members, retaining the full source
signature and keeping ordinary, async, and iterator ordinals separate.
For an iterator without a state-machine attribute, identify the factory
by the generated enumerator it constructs, not by the generated type's
ordinal or by the member name alone.
For a nested closure, keep the path of ordinals from the named member.
Resolve delegate targets on constructed local generic types back to the
matching open method definition; do not match by method name alone.

The key still includes the diagnostic kind, IL offset, and same-site
diagnostic ordinal. It also includes a SHA-256 fingerprint of the
closure body (or its async state-machine body) and the creator bodies
along its path. Hash instruction operands, locals and exception regions,
resolving metadata tokens to names. Replace closure and capture box type
names throughout the member's closure tree with local identities based
on their creation sites. Hash string literals as UTF-16 code units so
distinct literals remain distinct. Changing the suppressed body
invalidates the key even if its diagnostic stays at the same IL offset.
Changing a creator invalidates the key even if an identical sibling
inherits the original ordinal.

## Consequences

Unrelated closure renumbering and token movement no longer require
re-keying the existing `SessionQueue` suppression. If the scanner cannot
identify a unique creation site or resolve the generated owner to a
unique source member, it emits no suppression key. This applies to
unresolved state machines, local functions, display classes, and other
generated owners. Fix these findings in code rather than adding a key.
Moving or adding lambda creation sites in the same member can still
invalidate a key. The fingerprint
tracks emitted IL, not source text or the contents of called methods.
Top-level source members in the compiler's stable `<Program>` container
keep their existing identity. Its `<Main>$` adapter is eligible only
when it is the assembly entry point and calls a unique source `Main`
or starts that member's state machine.
Named-method keys and the separate blocking/polling allowlist are
unchanged.
