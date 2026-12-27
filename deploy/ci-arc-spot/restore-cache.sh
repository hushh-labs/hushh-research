#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Hussh
# SPDX-License-Identifier: Apache-2.0
# Cache bytes only. The protected caller supplies the expected digest and owns unpacking.
set -euo pipefail
if [[ $# != 2 || ! $1 =~ ^[0-9a-f]{64}$ || -z $2 ]]; then
  echo 'Usage: restore-cache.sh EXPECTED_SHA256 CACHE_DIRECTORY' >&2
  exit 2
fi
digest=$1
dir=$2
origin=https://ci-cache.ci-services.svc.cluster.local
[[ ${CI_CACHE_ORIGIN:-$origin} == "$origin" ]] || exit 2
mkdir -p -- "$dir"
dest="$dir/$digest"
verify() {
  local actual
  if command -v sha256sum >/dev/null; then
    actual=$(sha256sum <"$1") || return 1
  else
    actual=$(shasum -a 256 <"$1") || return 1
  fi
  [[ ${actual%% *} == "$digest" ]]
}
if [[ ! -f $dest ]] || ! verify "$dest"; then
  temp=$(mktemp "$dir/.restore.XXXXXXXX")
  trap 'rm -f -- "$temp"' EXIT
  curl -q --fail --silent --show-error --proto '=https' --noproxy '*' \
    --connect-timeout 3 --max-time 45 --max-filesize 1073741824 \
    --output "$temp" "$origin/v1/sha256/$digest"
  verify "$temp" || { echo 'Cache digest mismatch' >&2; exit 1; }
  mv -f -- "$temp" "$dest"
fi
printf '%s\n' "$dest"
