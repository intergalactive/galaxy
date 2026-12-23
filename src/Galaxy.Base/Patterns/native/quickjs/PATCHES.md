# Local patches to QuickJS-NG v0.18.0

- `libregexp.c` validates duplicate named captures by shared disjunction,
  enforces the group-name resource limit, and polls for interruption during
  VM dispatch and long-running match loops.
- `get_class_atom` checks `inclass` before rejecting `v`-mode class
  punctuation. Ordinary pattern atoms can contain `/`, `-`, and doubled
  punctuation such as `!!`; unescaped `[!!]` remains invalid.
