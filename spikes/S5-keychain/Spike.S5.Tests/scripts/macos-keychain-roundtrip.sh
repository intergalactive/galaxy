#!/usr/bin/env bash
set -euo pipefail

KC_PATH="$S5_KC_PATH"
KC_PW='s5-temp-keychain-pass'
ORIG_DEFAULT="$(security default-keychain -d user 2>/dev/null | sed -e 's/^[[:space:]]*"//' -e 's/"[[:space:]]*$//' || true)"
ORIG_LIST=()
while IFS= read -r line; do
  cleaned="$(printf '%s' "$line" | sed -e 's/^[[:space:]]*"//' -e 's/"[[:space:]]*$//')"
  if [ -n "$cleaned" ]; then
    ORIG_LIST+=("$cleaned")
  fi
done < <(security list-keychains -d user 2>/dev/null || true)

cleanup() {
  if [ "${#ORIG_LIST[@]}" -gt 0 ]; then
    security list-keychains -d user -s "${ORIG_LIST[@]}" >/dev/null 2>&1 || true
  fi
  if [ -n "$ORIG_DEFAULT" ]; then
    security default-keychain -d user -s "$ORIG_DEFAULT" >/dev/null 2>&1 || true
  fi
  security delete-keychain "$KC_PATH" >/dev/null 2>&1 || true
}
trap cleanup EXIT

security create-keychain -p "$KC_PW" "$KC_PATH"
security set-keychain-settings "$KC_PATH"
security unlock-keychain -p "$KC_PW" "$KC_PATH"
if [ "${#ORIG_LIST[@]}" -gt 0 ]; then
  security list-keychains -d user -s "$KC_PATH" "${ORIG_LIST[@]}"
else
  security list-keychains -d user -s "$KC_PATH"
fi
security default-keychain -d user -s "$KC_PATH"

run_bin() {
  local mode="$1"
  shift
  if [ "$mode" = "jit" ]; then
    "$S5_DOTNET" "$S5_JIT_DLL" "$@"
  else
    "$S5_AOT_EXE" "$@"
  fi
}

verify_roundtrip() {
  local mode="$1"
  local tag="$2"
  local secret_file="$3"
  local svc="galaxy.s5.${mode}.${tag}.$(date +%s)"
  local acct="acct-${tag}"

  run_bin "$mode" --mode os-keychain --data-dir "$S5_DATA_DIR" --action probe | grep -qx 'STATUS=available'
  run_bin "$mode" --mode os-keychain --data-dir "$S5_DATA_DIR" --action put --service "$svc" --account "$acct" --secret-stdin < "$secret_file" | grep -qx 'STATUS=ok'

  local got_file="$S5_SANDBOX/got-${mode}-${tag}.txt"
  run_bin "$mode" --mode os-keychain --data-dir "$S5_DATA_DIR" --action get --service "$svc" --account "$acct" > "$got_file"
  cmp -s "$secret_file" "$got_file" || { echo "MISMATCH for $mode/$tag" >&2; exit 11; }

  # Overwrite existing item in-place (SecItemUpdate path)
  run_bin "$mode" --mode os-keychain --data-dir "$S5_DATA_DIR" --action put --service "$svc" --account "$acct" --secret "updated-${mode}-${tag}" | grep -qx 'STATUS=ok'
  local updated
  updated="$(run_bin "$mode" --mode os-keychain --data-dir "$S5_DATA_DIR" --action get --service "$svc" --account "$acct")"
  [ "$updated" = "updated-${mode}-${tag}" ] || { echo "OVERWRITE MISMATCH: $updated" >&2; exit 12; }

  # Delete -> subsequent get is a miss
  run_bin "$mode" --mode os-keychain --data-dir "$S5_DATA_DIR" --action delete --service "$svc" --account "$acct" | grep -qx 'STATUS=deleted'
  set +e
  local miss_err
  miss_err="$(run_bin "$mode" --mode os-keychain --data-dir "$S5_DATA_DIR" --action get --service "$svc" --account "$acct" 2>&1)"
  local miss_rc=$?
  set -e
  [ "$miss_rc" -eq 6 ] || { echo "Expected exit 6 on miss, got $miss_rc: $miss_err" >&2; exit 13; }
  printf '%s' "$miss_err" | grep -q 'STATUS=not_found' || { echo "Expected STATUS=not_found, got: $miss_err" >&2; exit 14; }
}

for mode in jit aot; do
  verify_roundtrip "$mode" ascii "$S5_ASCII_FILE"
  verify_roundtrip "$mode" utf8 "$S5_UTF8_FILE"
  verify_roundtrip "$mode" 4k "$S5_4K_FILE"
done

echo 'MACOS_S5_ALL_OK=true'
