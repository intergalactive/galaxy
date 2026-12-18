## Summary

## Verification

## Architecture review

- [ ] **R3:** If Core needs leaf behavior, state which option you chose and why, in preference order (or mark not applicable):
  1. Move non-feature-specific code into Core or a base.
  2. Move the caller into the leaf and call back through an existing dispatch table.
  3. As a last resort, add a per-feature registration seam or table that the leaf registers and Core looks up.
