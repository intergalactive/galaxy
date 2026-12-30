<!-- Interim rows (ADR-0198) for catalog entries the runtime emits but the 18 §12 index does not
     list yet. Remove a row once the index gains it. None of these rows may be marked for replay. -->

| Tag / marker | Where it appears | Condition | Section |
|---|---|---|---|
| `<model>` | Inside `<model_information>` | a model is selected | 07 §4.4.1 |
| `<code_change_instructions>` | System prompt section | the section has content | 07 §4.4.1 |
| `<unknown>` (literal value, not a tag) | `Command:` line of `<user_shell_command_output>` | the command text is unavailable | §4.12 |
