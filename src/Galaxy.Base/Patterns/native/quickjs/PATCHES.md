# Local patches to QuickJS-NG v0.18.0

- `libregexp.c` validates duplicate named captures by shared disjunction,
  enforces the group-name resource limit, and polls for interruption during
  VM dispatch and long-running match loops.
- `get_class_atom` checks `inclass` before rejecting `v`-mode class
  punctuation. Ordinary pattern atoms can contain `/`, `-`, and doubled
  punctuation such as `!!`; unescaped `[!!]` remains invalid.
- `parse_unicode_property` rejects an empty value after `=`, so
  `\p{ASCII=}` and `\p{Letter=}` are syntax errors instead of falling through
  to the lone-property lookup.
- `re_emit_string_list` and `re_parse_char_class` take the match direction.
  Inside lookbehind, each string of a `v`-mode class or string-valued property
  is consumed backwards one character at a time (`re_emit_char_dir` and
  `re_emit_range_dir`); `(?<=[\q{ab}])c` matches `abc`.
- `REStringList` carries the syntactic ECMAScript MayContainStrings value.
  `\q{...}` sets it when an alternative is empty or longer than one character,
  and a string-valued property sets it. Union ORs it, intersection ANDs it, and
  subtraction keeps the left operand's value. Negated classes are rejected
  based on this value rather than on the computed string count, so
  `[^\q{ab}--\q{ab}]` is a syntax error and `[^\q{a}]` remains valid.
