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

test_worker_count() {
  local root=$1 membership=$2 cores hierarchy controllers group mount
  if ! cores="$(nproc 2>/dev/null || sysctl -n hw.logicalcpu 2>/dev/null)" ||
      ! [[ "$cores" =~ ^[0-9]+$ ]] || [ "$cores" -lt 4 ]; then
    echo 1
    return
  fi
  if [ -r "$membership" ]; then
    while IFS=: read -r hierarchy controllers group; do
      group="${group%/}"
      case "$group/" in */../*) group="" ;; /*) ;; *) continue ;; esac
      case "$hierarchy:$controllers" in
        0:)
          cpu_quota_allows_two_workers "$root" "$group" 2 || { echo 1; return; }
          ;;
        *)
          if [[ ",$controllers," == *,cpu,* ]]; then
            for mount in "$root/cpu" "$root/cpu,cpuacct" "$root/cpuacct,cpu"; do
              cpu_quota_allows_two_workers "$mount" "$group" 1 || { echo 1; return; }
            done
          fi
          ;;
      esac
    done < "$membership"
  fi
  echo 2
}
