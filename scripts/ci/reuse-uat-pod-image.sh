#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
# Copy the private agent image a healthy UAT release proved, when its inputs equal
# the selected commit's. Prints the source reference after a proven copy, prints
# nothing when no release qualifies (the caller then builds), and fails when
# qualifying evidence is malformed or the copy is not byte-identical.
set -euo pipefail

tools="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
target_sha="${1:?target commit is required}"
destination="${2:?destination repository:tag is required}"
source_repository="us-central1-docker.pkg.dev/hushh-pda-uat/one-pod-release/consent-protocol-pod"
[[ "$target_sha" =~ ^[0-9a-f]{40}$ ]] || { echo "A full commit is required." >&2; exit 1; }
[[ "$destination" =~ ^us-central1-docker\.pkg\.dev/hushh-pda/one-pod-release/consent-protocol-pod:prod-${target_sha}-[1-9][0-9]*-[1-9][0-9]*$ ]] \
  || { echo "Unexpected private agent image destination." >&2; exit 1; }

git fetch --force --no-tags origin 'refs/tags/deployed/uat/*:refs/tags/deployed/uat/*' >&2
candidates="$(git for-each-ref --sort=-creatordate --count=200 \
  --format='%(refname) %(*objectname)' refs/tags/deployed/uat/ \
  | python3 "$tools/image_input_manifest.py" candidates --kind pod --target "$target_sha")"

while read -r tag _commit; do
  [[ -n "$tag" ]] || continue
  recorded="$(git for-each-ref --format='%(contents)' "$tag" | sed -n 's/^pod_image: //p')"
  # Releases before this record, or without a backend, prove no agent image.
  [[ -n "$recorded" ]] || continue
  digest="${recorded#"${source_repository}@"}"
  if [[ "$recorded" != "${source_repository}@${digest}" || ! "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]; then
    echo "The recorded UAT agent image is malformed; refusing reuse." >&2
    exit 1
  fi
  docker buildx imagetools create --tag "$destination" "$recorded" >&2
  copied="$(gcloud artifacts docker images describe "$destination" \
    --project=hushh-pda --format='value(image_summary.digest)')"
  if [[ "$copied" != "$digest" ]]; then
    echo "The copied agent image differs from the one UAT proved." >&2
    exit 1
  fi
  printf '%s\n' "$recorded"
  exit 0
done <<< "$candidates"
echo "No healthy UAT release proves an agent image with these inputs." >&2
