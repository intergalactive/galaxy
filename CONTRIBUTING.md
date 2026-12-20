# Contributing

See the [build and test instructions](README.md#building-and-testing) and
[CI checkpoint guide](docs/checkpoints/README.md).

## Bug priorities

Every bug has exactly one priority label:

| Label | Use for |
| --- | --- |
| `P0` | Red check on `main`, merge regression, crash, data loss, or exploitable security defect. |
| `P1` | Reproducible spec violation or correctness defect. |
| `P2` | Narrow defect, deferred edge case, or maintenance. |
| `P3` | Cosmetic or unlikely defect. |

Scheduled failures are filed automatically: `P0` when the same job passed on
the workflow's previous completed scheduled run on `main`, `P1` otherwise. Repeat
failures comment on the open issue without lowering its priority.
