# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Stop obsolete merge-group compute only on an unambiguous ref advertisement."""

import json
import os
import subprocess
from pathlib import Path

from reap_orphaned_queue_runs import REPOSITORY, SHA_RE, extract_queue_target


def check(*, coordinator=False):
    env = os.environ
    if env.get("GITHUB_EVENT_NAME") != "merge_group" or env.get("GITHUB_REPOSITORY") != REPOSITORY:
        return
    if coordinator and (env.get("CI_COMPUTE_MODE") != "cloudbuild" or not env.get("GH_TOKEN")):
        return
    try:
        event = json.loads(Path(env["GITHUB_EVENT_PATH"]).read_text())
        group = event["merge_group"]
        ref, head = group["head_ref"], group["head_sha"]
        base, parent = group["base_ref"], group["base_sha"]
        branch = extract_queue_target(ref.removeprefix("refs/heads/"))
        if (event["action"] != "checks_requested" or event["repository"]["full_name"] != REPOSITORY
                or not branch or branch == "main" or base != f"refs/heads/{branch}"
                or not ref.startswith("refs/heads/") or ref != env["GITHUB_REF"]
                or head != env["GITHUB_SHA"] or head == parent
                or not SHA_RE.fullmatch(head) or not SHA_RE.fullmatch(parent)):
            return
        # The base checkout disables persisted credentials. Keep its token on the coordinator.
        auth = ["-c", "credential.helper=!gh auth git-credential"] if coordinator else []
        result = subprocess.run(["git", *auth, "ls-remote", "--heads", "origin", base, ref],
                                capture_output=True, text=True, timeout=5)
        if result.returncode or result.stderr:
            return
        live = {}
        for line in result.stdout.splitlines():
            sha, name = line.split("\t")
            if name not in (base, ref) or name in live or not SHA_RE.fullmatch(sha):
                return
            live[name] = sha
    except (KeyError, TypeError, AttributeError, ValueError, OSError, subprocess.SubprocessError):
        return
    # Require a positive control in the SAME response. Landed or moving bases run normally.
    if live.get(base) == parent and live.get(ref) != head:
        raise SystemExit("Obsolete queue group at unchanged destination. No green receipt.")


if __name__ == "__main__":
    check()
