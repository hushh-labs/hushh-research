#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Bind UI review inheritance to the merge tree GitHub actually checked out."""
import json
import os
from pathlib import Path
import re
import subprocess


def git(*args):
    return subprocess.check_output(["git", *args], text=True, stderr=subprocess.DEVNULL).strip()


def resolve():
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    protected_uat_release = False
    if os.environ["GITHUB_EVENT_NAME"] == "pull_request":
        # Event base.sha can lag the synthetic merge's first parent. Only use
        # the tested parent after proving this is the expected PR head's merge.
        head = event["pull_request"]["head"]["sha"]
        parents = git("show", "-s", "--format=%P", "HEAD").split()
        if (not re.fullmatch(r"[0-9a-f]{40}", head) or len(parents) != 2
                or parents[1] != head or git("rev-parse", "HEAD") != os.environ["GITHUB_SHA"]):
            raise ValueError("UI review base requires the exact checked-out PR merge")
        base = parents[0]
    elif os.environ["GITHUB_EVENT_NAME"] == "merge_group":
        base = os.environ.get("WEB_CORE_BASE_SHA", "")
    else:
        base = ""
        if os.environ["GITHUB_EVENT_NAME"] == "workflow_dispatch":
            inputs = event.get("inputs") or {}
            isolated = inputs.get("uat_candidate_sha") if os.environ.get("GITHUB_REF") == "refs/heads/main" else ""
            if isolated and inputs.get("scope") == "all":
                base = inputs.get("uat_base_sha", "")
                if git("rev-parse", "HEAD") != isolated:
                    raise ValueError("Isolated UAT review requires the exact checked-out candidate")
            elif os.environ.get("GITHUB_REF") in {"refs/heads/uat", "refs/heads/uat-isolated"} and inputs.get("scope") == "all":
                base = inputs.get("uat_base_sha", "")
                if base and git("rev-parse", "HEAD") != os.environ.get("GITHUB_SHA"):
                    raise ValueError("UAT review base requires the exact checked-out source")
                protected_uat_release = os.environ.get("GITHUB_REF") == "refs/heads/uat"
            if not base:
                return ""  # Preserve ordinary manual validation's own receipts.
    if not re.fullmatch(r"[0-9a-f]{40}", base):
        raise ValueError("Missing valid UI review base")
    # Normal UAT can replace a release from the retained isolated history.
    # Compare the observed commit's contents; ancestry is not release authority.
    git("cat-file", "-e", f"{base}^{{commit}}")
    if not protected_uat_release:
        subprocess.run(["git", "merge-base", "--is-ancestor", base, "HEAD"], check=True)
    return base


if __name__ == "__main__":
    print(resolve())
