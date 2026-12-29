# ADR-0103: ECMAScript regular expressions

- **Status:** Accepted
- **Date:** 2026-12-23

## Context

Shell output matching and later policy and evaluation callers need the same
ECMAScript parser and matcher. Invalid input must be reported before waiting for
output; a slow match must not extend that wait indefinitely.

## Decision

Use the regex VM and Unicode tables from QuickJS-NG v0.18.0 in `Galaxy.Base`.
Vendor the two translation units, headers, Unicode tables, and licenses, not
the JavaScript interpreter. Use the
[verified v0.18.0 archive pin](../../spikes/S9-quickjs/native/UPSTREAM.md) from the
[QuickJS spike](../../spikes/S9-quickjs/VERDICT.md), which proved shared-library
loading and static NativeAOT linking on all eight native targets. A build
stamp tracks the shim, vendored code, and build rules; no source download is
required. CLR builds copy the native library; ReadyToRun packages stage it
next to the executables. NativeAOT links it into the executable. Both packages
ship the MIT and Unicode notices. Publish requires a native runner. The bridge
uses fixed P/Invoke entry points, no dynamic managed code or reflection.
Additional NativeAOT test entry points can opt in with `GalaxyLinkEcmaRegex`.
The Linux x64 Release shared library is about 133 KiB. If a later component
links the full interpreter into the same executable, it must isolate the
native symbols: the two builds use different allocator and interrupt contexts.

`TryCompile` checks flags and returns immutable bytecode or a stable error kind
and message. `MatchAsync` reports match, no match, budget exceeded, cancellation,
or a resource limit. Its monotonic budget includes worker scheduling. A deadline
or cancellation can atomically complete a queued match without waiting for a
worker. Once a worker claims the match, it checks both before entering native
code and polls through QuickJS's regex interrupt callback during VM dispatch and
long-running match loops. A running match completes only after native execution
has unwound and the worker has released its match state.

The match is a stateless boolean test from index zero. The `y` flag anchors the
test there; `d` and `g` are accepted but do not expose indices or a mutable
`lastIndex`. The `i` flag or a case-insensitive caller setting enables the
engine's locale-independent fold. `u` and `v` are mutually exclusive. Input and
pattern transport preserve UTF-16 code units, including NUL and lone surrogates.
The [vendored parser patch](../../src/Galaxy.Base/Patterns/native/quickjs/PATCHES.md)
applies `v`-mode character-class punctuation restrictions only inside classes,
not to ordinary pattern atoms.

## Alternatives and trade-offs

A translation to interpreted .NET Regex would avoid native build tooling.
Its match timeout would not add cancellation or fix semantics. The ECMAScript
option does not implement the ECMAScript grammar: it accepts non-JavaScript
groups, and lacks Unicode code-point escapes and Unicode-set rules. Translation
would also have to preserve lookbehind direction, unmatched backreferences,
line terminators, escape rules, and case folding across modes. The shared test
table checks those behaviors without duplicating a grammar.

The native engine follows the pinned QuickJS Unicode tables and its supported
ECMAScript features, not a particular browser release or future language
edition. Resource limits are deliberate differences from unbounded language
semantics: a pattern can use up to 16,384 UTF-16 code units, compilation has
a native stack bound, and the engine's working allocations are bounded to
16 MiB per invocation. Capture names are limited to 300 UTF-16 code units;
reusing a name is a syntax error unless a common disjunction separates the
captures into different alternatives. Engine capture and register limits
also apply.

## Verification

The existing JIT/NativeAOT architecture probe runs the same conformance table
as the Base tests. There is no new CI job. The Base tests also verify stable
diagnostics, catastrophic-backtracking budget results, native interruption
before task completion, and cancellation. The staged package smoke exercises
the regex engine in both publish forms.

## Update (2026-12-29)

[#366](https://github.com/intergalactive/galaxy/issues/366) closes three
`u`/`v`-mode conformance gaps with further
[vendored parser patches](../../src/Galaxy.Base/Patterns/native/quickjs/PATCHES.md).
An empty Unicode property value such as `\p{ASCII=}` is a syntax error.
String-valued classes and properties inside lookbehind match backwards.
Negated classes are rejected by the syntactic MayContainStrings rule from the
specification, not by the strings left after set operations. The shared
JIT/NativeAOT table covers each case and nearby controls.
