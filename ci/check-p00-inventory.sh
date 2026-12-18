#!/usr/bin/env bash
set -euo pipefail
shopt -s nullglob
failed=0

if [[ ! -s NOTICE ]]; then
    printf 'Missing or empty root NOTICE\n' >&2
    failed=1
fi

for id in S{1..11}; do
    verdicts=(spikes/"$id"-*/VERDICT.md)
    if (( ${#verdicts[@]} != 1 )); then
        printf 'Expected exactly one %s verdict, found %s\n' "$id" "${#verdicts[@]}" >&2
        failed=1
    elif [[ ! -f ${verdicts[0]} || ! -s ${verdicts[0]} ]]; then
        printf 'Verdict is not a nonempty file: %s\n' "${verdicts[0]}" >&2
        failed=1
    fi
done

exit "$failed"
