#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
#
# Root half of a Cloud Build lane (deploy/ci.cloudbuild.yaml): give the
# ubuntu:24.04 step the shape of a GitHub ubuntu-24.04 runner before
# cloudbuild_lane_runner.py executes the ci.yml job as the unprivileged
# `runner` user with passwordless sudo, exactly as GitHub runs it. Base tools
# only; every job-specific package is installed by the job's own steps.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends \
  ca-certificates curl wget git sudo gnupg lsb-release tzdata locales \
  python3 python3-yaml xz-utils zstd unzip zip jq file procps psmisc rsync \
  build-essential ripgrep >/dev/null
if ! id runner >/dev/null 2>&1; then
  useradd --create-home --uid 1001 --shell /bin/bash runner
fi
printf 'runner ALL=(ALL) NOPASSWD:ALL\n' > /etc/sudoers.d/runner
chmod 0440 /etc/sudoers.d/runner
git config --system --add safe.directory '*'
mkdir -p /workspace/artifacts
chown -R runner:runner /workspace
echo "Lane container ready: $(. /etc/os-release && echo "$PRETTY_NAME"), $(nproc) CPUs, $(free -g | awk '/Mem:/ {print $2}') GiB"
