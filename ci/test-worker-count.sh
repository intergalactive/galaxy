#!/usr/bin/env bash

# Check the cgroup and every ancestor visible in the mounted controller.
cpu_quota_allows_two_workers() {
  local controller=$1 group=$2 version=$3 path quota period
  while :; do
    path="$controller$group"
    if [ "$version" = 2 ] && [ -e "$path/cpu.max" ]; then
      read -r quota period < "$path/cpu.max" || return 1
      if [ "$quota" != max ]; then
        four_cpus_in_quota "$quota" "$period" || return 1
      fi
    elif [ "$version" = 1 ] && [ -e "$path/cpu.cfs_quota_us" ]; then
      read -r quota < "$path/cpu.cfs_quota_us" || return 1
      if [ "$quota" != -1 ]; then
        read -r period < "$path/cpu.cfs_period_us" || return 1
        four_cpus_in_quota "$quota" "$period" || return 1
      fi
    fi
    [ -n "$group" ] || break
    group="${group%/*}"
  done
}

four_cpus_in_quota() {
  [[ "$1" =~ ^[1-9][0-9]*$ && "$2" =~ ^[1-9][0-9]*$ ]] &&
    (( $1 / $2 >= 4 ))
}

mounted_cpu_quota_allows_two_workers() {
  local mountinfo=$1 group=$2 version=$3 line root mount relative found=false
  local -a mount_fields fs_fields
  while IFS= read -r line; do
    [[ "$line" == *" - "* ]] || continue
    read -r -a fs_fields <<< "${line#* - }"
    case "$version:${fs_fields[0]}" in
      2:cgroup2) ;;
      1:cgroup) [[ ",${fs_fields[2]}," == *,cpu,* ]] || continue ;;
      *) continue ;;
    esac
    read -r -a mount_fields <<< "${line%% - *}"
    # mountinfo escapes whitespace and backslashes in paths as octal bytes.
    printf -v root '%b' "${mount_fields[3]}"
    printf -v mount '%b' "${mount_fields[4]}"
    root="${root%/}"
    case "$group" in
      "$root"|"$root/"*) relative="${group#"$root"}" ;;
      *) continue ;;
    esac
    [ -d "${mount%/}$relative" ] || continue
    found=true
    cpu_quota_allows_two_workers "${mount%/}" "${relative%/}" "$version" || return 1
  done < "$mountinfo"
  [ "$found" = true ]
}

test_worker_count() {
  local mountinfo=$1 membership=$2 cores hierarchy controllers group version
  if ! cores="$(unset OMP_NUM_THREADS OMP_THREAD_LIMIT; nproc 2>/dev/null || sysctl -n hw.logicalcpu 2>/dev/null)" ||
      ! [[ "$cores" =~ ^[0-9]+$ ]] || [ "$cores" -lt 4 ]; then
    echo 1
    return
  fi
  if [ -r "$membership" ]; then
    while IFS=: read -r hierarchy controllers group; do
      case "$hierarchy:$controllers" in
        0:) version=2 ;;
        *) [[ ",$controllers," == *,cpu,* ]] || continue; version=1 ;;
      esac
      case "$group/" in */../*|*/./*) echo 1; return ;; /*) ;; *) echo 1; return ;; esac
      if [ ! -r "$mountinfo" ] || ! mounted_cpu_quota_allows_two_workers "$mountinfo" "$group" "$version"; then
        echo 1
        return
      fi
    done < "$membership"
  fi
  echo 2
}
