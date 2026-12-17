#!/usr/bin/env bash
set -euo pipefail

if [[ "$HOME" != "$S5_SANDBOX/home" || "$XDG_DATA_HOME" != "$S5_SANDBOX/data" || "$XDG_RUNTIME_DIR" != "$S5_SANDBOX/runtime" ]]; then
  echo 'Refusing to lock a keyring outside the S5 test sandbox.' >&2
  exit 1
fi
unset GNOME_KEYRING_CONTROL FLATPAK_ID SNAP SNAP_NAME SNAP_INSTANCE_NAME SECRET_BACKEND SECRET_FILE_TEST_PATH SECRET_FILE_TEST_PASSWORD
printf '%s' 's5-isolated-keyring' | gnome-keyring-daemon --unlock --components=secrets >/dev/null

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
  local svc="galaxy.s5.${mode}.${tag}"
  local acct="acct-${tag}"

  run_bin "$mode" --mode os-keychain --data-dir "$S5_DATA_DIR" --action probe | grep -qx 'STATUS=available'
  run_bin "$mode" --mode os-keychain --data-dir "$S5_DATA_DIR" --action put --service "$svc" --account "$acct" --secret-stdin < "$secret_file" | grep -qx 'STATUS=ok'

  local got_file="$S5_SANDBOX/got-${mode}-${tag}.txt"
  run_bin "$mode" --mode os-keychain --data-dir "$S5_DATA_DIR" --action get --service "$svc" --account "$acct" > "$got_file"
  cmp -s "$secret_file" "$got_file" || { echo "MISMATCH for $mode/$tag" >&2; exit 11; }

  # Overwrite existing item in-place and confirm updated value
  run_bin "$mode" --mode os-keychain --data-dir "$S5_DATA_DIR" --action put --service "$svc" --account "$acct" --secret "updated-${mode}-${tag}" | grep -qx 'STATUS=ok'
  local updated
  updated="$(run_bin "$mode" --mode os-keychain --data-dir "$S5_DATA_DIR" --action get --service "$svc" --account "$acct")"
  [ "$updated" = "updated-${mode}-${tag}" ] || { echo "OVERWRITE MISMATCH: $updated" >&2; exit 12; }

  # Delete -> subsequent get must be a miss (exit 6 / STATUS=not_found)
  run_bin "$mode" --mode os-keychain --data-dir "$S5_DATA_DIR" --action delete --service "$svc" --account "$acct" | grep -qx 'STATUS=deleted'
  set +e
  local miss_err
  miss_err="$(run_bin "$mode" --mode os-keychain --data-dir "$S5_DATA_DIR" --action get --service "$svc" --account "$acct" 2>&1)"
  local miss_rc=$?
  set -e
  [ "$miss_rc" -eq 6 ] || { echo "Expected exit 6 on miss, got $miss_rc: $miss_err" >&2; exit 13; }
  printf '%s' "$miss_err" | grep -q 'STATUS=not_found' || { echo "Expected STATUS=not_found, got: $miss_err" >&2; exit 14; }
}

# Use a live, unlocked service: an unreachable bus would mask a missing sandbox guard.
verify_sandbox_rejected() {
  local mode="$1" action output rc
  local -a args
  for action in probe put get delete; do
    args=(--mode os-keychain --data-dir "$S5_DATA_DIR" --action "$action")
    if [[ "$action" != probe ]]; then
      args+=(--service galaxy.s5.sandbox --account sandbox-user)
    fi
    if [[ "$action" == put ]]; then
      args+=(--secret-stdin)
    fi
    rc=0
    output="$(XDG_DATA_HOME="$S5_DATA_DIR" run_bin "$mode" "${args[@]}" < "$S5_ASCII_FILE" 2>&1)" || rc=$?
    if [[ "$rc" != 3 || "$output" != *"STATUS=unavailable "* ]]; then
      echo "Expected sandboxed $mode $action to report unavailable (3), got $rc" >&2
      exit 15
    fi
    if [[ -n "$(find "$S5_DATA_DIR" -mindepth 1 -print -quit)" ]]; then
      echo "Sandboxed $mode $action created fallback data" >&2
      exit 16
    fi
  done
}

for mode in jit aot; do
  verify_roundtrip "$mode" ascii "$S5_ASCII_FILE"
  verify_roundtrip "$mode" utf8 "$S5_UTF8_FILE"
  verify_roundtrip "$mode" 4k "$S5_4K_FILE"
  FLATPAK_ID=org.example.S5 SECRET_BACKEND=service verify_sandbox_rejected "$mode"
  SNAP=/snap/s5/current verify_sandbox_rejected "$mode"
  SNAP=/snap/s5/current SECRET_BACKEND=service verify_sandbox_rejected "$mode"
done
echo 'SANDBOX_NO_FALLBACK_OK=true'

# Store an inspection item via NativeAOT and verify default collection, label, and exact attributes.
INSPECT_SVC='galaxy.s5.inspect'
INSPECT_ACCT='inspect-acct'
run_bin aot --mode os-keychain --data-dir "$S5_DATA_DIR" --action put --service "$INSPECT_SVC" --account "$INSPECT_ACCT" --secret 'inspect-payload-123' | grep -qx 'STATUS=ok'

verify_attributes() {
  local ITEMS FOUND_ITEM item_path LABEL ATTRS KEY_COUNT
  ITEMS="$(gdbus call --session --dest org.freedesktop.secrets --object-path /org/freedesktop/secrets/aliases/default --method org.freedesktop.DBus.Properties.Get org.freedesktop.Secret.Collection Items)"
  echo "GDBUS_DEFAULT_ITEMS=$ITEMS"
  FOUND_ITEM=0
  for item_path in $(printf '%s' "$ITEMS" | grep -oE "/org/freedesktop/secrets/collection/[^']+"); do
    LABEL="$(gdbus call --session --dest org.freedesktop.secrets --object-path "$item_path" --method org.freedesktop.DBus.Properties.Get org.freedesktop.Secret.Item Label)"
    ATTRS="$(gdbus call --session --dest org.freedesktop.secrets --object-path "$item_path" --method org.freedesktop.DBus.Properties.Get org.freedesktop.Secret.Item Attributes)"
    echo "GDBUS_ITEM_LABEL=$LABEL"
    echo "GDBUS_ITEM_ATTRS=$ATTRS"
    if printf '%s' "$LABEL" | grep -Fq "'${INSPECT_SVC}/${INSPECT_ACCT}'"; then
      FOUND_ITEM=1
      printf '%s' "$ATTRS" | grep -Fq "'service': '${INSPECT_SVC}'" || { echo "Missing service attr: $ATTRS" >&2; exit 21; }
      printf '%s' "$ATTRS" | grep -Fq "'username': '${INSPECT_ACCT}'" || { echo "Missing username attr: $ATTRS" >&2; exit 22; }
      printf '%s' "$ATTRS" | grep -Fq "'xdg:schema': 'org.freedesktop.Secret.Generic'" || { echo "Missing expected xdg:schema: $ATTRS" >&2; exit 23; }
      KEY_COUNT="$(printf '%s' "$ATTRS" | grep -oE "'[^']+':" | wc -l | tr -d ' ')"
      [ "$KEY_COUNT" = "3" ] || { echo "Expected exactly 3 attributes (service, username, xdg:schema), got $KEY_COUNT: $ATTRS" >&2; exit 24; }
    fi
  done
  [ "$FOUND_ITEM" -eq 1 ] || { echo 'Inspect item not found in /org/freedesktop/secrets/aliases/default!' >&2; exit 25; }
  echo 'GDBUS_ATTRIBUTES_VERIFIED=true'
}
verify_attributes

# Two-way secret-tool interop when secret-tool is installed on PATH.
if command -v secret-tool >/dev/null 2>&1; then
  ST_GOT="$(secret-tool lookup service "$INSPECT_SVC" username "$INSPECT_ACCT")"
  [ "$ST_GOT" = "inspect-payload-123" ] || { echo "secret-tool lookup mismatch: '$ST_GOT'" >&2; exit 31; }
  echo 'SECRET_TOOL_LOOKUP_OK=true'

  printf '%s' 'from-secret-tool-🚀' | secret-tool store --label='galaxy.s5.fromtool/tool-acct' service 'galaxy.s5.fromtool' username 'tool-acct'
  AOT_READ="$(run_bin aot --mode os-keychain --data-dir "$S5_DATA_DIR" --action get --service 'galaxy.s5.fromtool' --account 'tool-acct')"
  [ "$AOT_READ" = "from-secret-tool-🚀" ] || { echo "S5 AOT failed to read secret-tool item: '$AOT_READ'" >&2; exit 32; }
  JIT_READ="$(run_bin jit --mode os-keychain --data-dir "$S5_DATA_DIR" --action get --service 'galaxy.s5.fromtool' --account 'tool-acct')"
  [ "$JIT_READ" = "from-secret-tool-🚀" ] || { echo "S5 JIT failed to read secret-tool item: '$JIT_READ'" >&2; exit 33; }
  run_bin aot --mode os-keychain --data-dir "$S5_DATA_DIR" --action delete --service 'galaxy.s5.fromtool' --account 'tool-acct' | grep -qx 'STATUS=deleted'
  echo 'SECRET_TOOL_STORE_INTEROP_OK=true'
else
  echo 'SECRET_TOOL_SKIPPED=not-installed'
fi

# Leave the inspection item in this disposable keyring and lock the collection, not the D-Bus session.
gdbus call --session --dest org.freedesktop.secrets --object-path /org/freedesktop/secrets \
  --method org.freedesktop.Secret.Service.Lock "['/org/freedesktop/secrets/aliases/default']" >/dev/null
gdbus call --session --dest org.freedesktop.secrets --object-path /org/freedesktop/secrets/aliases/default \
  --method org.freedesktop.DBus.Properties.Get org.freedesktop.Secret.Collection Locked | grep -Fq '<true>'

verify_delete_failure() {
  local mode="$1" acct="$2" expected_rc="$3" status="$4"
  local rc=0 output
  output="$(run_bin "$mode" --mode os-keychain --data-dir "$S5_DATA_DIR" --action delete \
    --service "$INSPECT_SVC" --account "$acct" 2>&1)" || rc=$?
  if [[ "$rc" != "$expected_rc" || "$output" != *"STATUS=$status "* ]]; then
    echo "Expected $mode delete for $acct to report $status ($expected_rc), got $rc: $output" >&2
    exit 41
  fi
}

for mode in jit aot; do
  verify_delete_failure "$mode" "$INSPECT_ACCT" 3 unavailable
  verify_delete_failure "$mode" missing-account 6 not_found
done
echo 'LOCKED_DELETE_OK=true'
echo 'LINUX_S5_ALL_OK=true'
