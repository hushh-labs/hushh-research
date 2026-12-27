#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
#
# Trusted base script, shared by the Ubuntu fallback and ci-base.Dockerfile.
set -euo pipefail
packages=(
  ca-certificates curl wget git sudo gnupg lsb-release tzdata locales
  python3 python3-yaml xz-utils zstd unzip zip jq file procps psmisc rsync
  build-essential ripgrep zsh gh
)

package_versions() {
  dpkg-query -W -f='${db:Status-Status} ${Package} ${Version}\n' "${packages[@]}"
}

install_base() {
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends "${packages[@]}" >/dev/null
  if ! id runner >/dev/null 2>&1; then
    useradd --create-home --uid 1001 --shell /bin/bash runner
  fi
  printf 'runner ALL=(ALL) NOPASSWD:ALL\n' > /etc/sudoers.d/runner
  chmod 0440 /etc/sudoers.d/runner
}

# Run as runner in a separate shell with errexit, away from the PR checkout.
# Match the paths checked by cloudbuild_lane_runner.py, including both uv uses.
verify_tools() {
  cd /home/runner
  [[ $(id -u) == 1001 && $HOME == "$PWD" && -w . ]] || return 1
  . /etc/os-release
  [[ $ID == ubuntu && $VERSION_ID == 24.04 ]] || return 1
  package_versions | diff -u /etc/ci-base-packages -
  python3 -I -c 'import yaml'
  zsh --version | grep -E '^zsh 5\.'
  gh --version | grep -E '^gh version 2\.'
  local cache=$PWD/hostedtoolcache major node version python
  for major in 24 22; do
    for node in "$cache"/node/"$major".*/x64/bin/node; do
      version=$("$node" --version)
      [[ $version =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || return 1
      [[ $node == "$cache/node/${version#v}/x64/bin/node" && -x ${node%/*}/npm ]] || return 1
    done
  done
  for uv in "$cache/uv-bootstrap/uv" "$cache/uv/0.10.10/uv"; do
    "$uv" --version | grep -E '^uv 0\.10\.10( |$)'
  done
  python=$(UV_PYTHON_INSTALL_DIR="$cache/python" "$cache/uv-bootstrap/uv" python find --managed-python --offline 3.13)
  "$python" -I -c 'import sys; assert sys.version_info[:2] == (3, 13)'
  local jdk=$cache/Java_Temurin-Hotspot_jdk/21/x64
  "$jdk/bin/javac" -version | grep -E '^javac 21(\.|$)'
  "$jdk/bin/java" -version 2>&1 | grep 'Temurin-21\.'
  local sdk=$PWD/android-sdk gradle
  [[ -x $sdk/cmdline-tools/latest/bin/sdkmanager && -x $sdk/platform-tools/adb ]] || return 1
  grep -E '^Pkg.Revision *= *16\.0(\.0)?[[:space:]]*$' "$sdk/cmdline-tools/latest/source.properties"
  [[ -s $sdk/platforms/android-36/android.jar && -x $sdk/build-tools/36.0.0/aapt2 ]] || return 1
  for gradle in .gradle/wrapper/dists/gradle-8.14.3-all/*; do
    [[ -f $gradle/gradle-8.14.3-all.zip.ok && -x $gradle/gradle-8.14.3/bin/gradle ]] || return 1
  done
}

case ${1:-} in
  --install-base)
    install_base
    package_versions > /etc/ci-base-packages
    exit ;;
  --verify) verify_tools; exit ;;
  '') ;;
  *) exit 2 ;;
esac

if [[ -f /etc/ci-base-packages ]] && sudo -n -u runner -H bash "$0" --verify; then
  echo 'Verified CI base image, skipping package installation.'
else
  echo 'Using Ubuntu bootstrap and on-demand lane tool setup.'
  install_base
  # The runner trusts file presence. Keep incompatible image caches out of
  # its lookup paths and leave the mounted workspace untouched.
  for path in /home/runner/{hostedtoolcache,android-sdk,.gradle/wrapper/dists}; do
    if [[ -d $path ]]; then
      mv "$path" "$path.rejected"
    fi
  done
fi
git config --system --add safe.directory '*'
mkdir -p /workspace/artifacts
chown -R runner:runner /workspace
echo "Lane container ready: $(. /etc/os-release && echo "$PRETTY_NAME"), $(nproc) CPUs, $(free -g | awk '/Mem:/ {print $2}') GiB"
