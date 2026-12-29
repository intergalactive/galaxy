## Summary

## Verification

- [ ] Batched local review fixes, necessary base syncs and generated-file
  fixes into one reviewed candidate; ran `python3 ci/preflight.py` on that
  integration tree (record any subset or hosted-only diagnostic).
- Preflight evidence (paste the `Preflight evidence:` line, including `base_ref` and `base`):
- Local checks and results:

## Architecture review

- [ ] **R3:** If Core needs leaf behavior, state which option you chose and why, in preference order (or mark not applicable):
  1. Move non-feature-specific code into Core or a base.
  2. Move the caller into the leaf and call back through an existing dispatch table.
  3. As a last resort, add a per-feature registration seam or table that the leaf registers and Core looks up.
