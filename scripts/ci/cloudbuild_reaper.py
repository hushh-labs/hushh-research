# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Best-effort cleanup of superseded GitHub PR builds before lane submission."""

from __future__ import annotations

import re
import sys
from typing import Any, Mapping

import ci_compute_backend as cb

_SHA = re.compile("[0-9a-f]{40}")
_NUMBER = re.compile("[1-9][0-9]*")


def _superseded(
    build: Mapping[str, Any],
    policy: cb.Policy,
    config: Mapping[str, Any],
    facts: cb.Facts,
    run_id: str,
) -> bool:
    if build.get("status") not in ("QUEUED", "WORKING") or not re.fullmatch(
        "[a-zA-Z0-9-]+", build.get("id", "")
    ):
        return False

    # Use exactly the substitutions joined by the trusted lane step.
    keys = cb.facts_keys(config.get("substitutions", {})) or [cb.FACTS_KEY]
    old = cb.decode_facts("".join(build["substitutions"].get(key, "") for key in keys))
    # A repository and PR identify the head ref (refs/pull/<number>/head).
    # Attempts are local to a run. A delayed coordinator must spare newer runs.
    if not (
        old["origin"] == "github"
        and old["event"] == facts.event
        and old["repository"] == facts.repository
        and old["pr"] == facts.pr
        and old["base_ref"] == facts.base_ref
        and old["job"] in policy.lanes
        and _NUMBER.fullmatch(old["run_attempt"])
        and _NUMBER.fullmatch(old["run_id"])
        and int(old["run_id"]) < int(run_id)
        and _SHA.fullmatch(old["base_sha"])
        and _SHA.fullmatch(old["pr_head_sha"])
        and _SHA.fullmatch(old["sha"])
        and old["pr_head_sha"] != facts.pr_head_sha
        and old["sha"] != facts.sha
    ):
        return False

    # Tags are an index only. Require agreement with the decoded facts and
    # verify the canonical worker, substitutions, and steps as for adoption.
    tags = build["tags"]
    (key,) = (tag for tag in tags if re.fullmatch("ck-[0-9a-f]{40}", tag))
    lane = cb.Lane(old["job"], old["shard"])
    expected = cb.lane_tags(lane, old, key)
    machine = [tag for tag in tags if re.fullmatch("machine-[A-Za-z0-9_-]+", tag)]
    return (
        len(machine) <= 1
        and sorted(tags) == sorted(expected + machine)
        and not cb.build_trust_problems(build, policy=policy, config=config, payload=old)
    )


def reap(
    api: cb.CloudBuildApi,
    policy: cb.Policy,
    config: Mapping[str, Any],
    facts: cb.Facts,
    env: Mapping[str, str],
) -> None:
    """Skip ambiguous builds. Listing or cancellation failures never block new lanes."""
    run_id = env.get("GITHUB_RUN_ID", "")
    if not (
        facts.event == "pull_request"
        and facts.repository == policy.repository
        and facts.base_ref
        and _NUMBER.fullmatch(facts.pr)
        and _NUMBER.fullmatch(run_id)
        and _SHA.fullmatch(facts.pr_head_sha)
        and _SHA.fullmatch(facts.sha)
    ):
        return
    apis = [api]
    if getattr(policy, "global_pool_enabled", False):
        global_region = getattr(policy, "global_pool_region", "global")
        for_region = getattr(api, "for_region", None)
        if (
            global_region
            and global_region != getattr(api, "region", policy.region)
            and callable(for_region)
        ):
            candidate = for_region(global_region)
            if candidate is not None and candidate is not api and isinstance(api, cb.CloudBuildApi):
                apis.append(candidate)
    for client in apis:
        try:
            builds = client.list_builds(
                f'tags="hussh-ci" AND tags="pr-{facts.pr}" AND tags="origin-github" '
                'AND tags="ev-pull_request" AND (status="WORKING" OR status="QUEUED")',
                page_size=200,
            )
            if not isinstance(builds, list):
                raise ValueError("invalid builds list")
        except Exception as error:
            print(f"Cloud Build reaper list failed ({type(error).__name__}).", file=sys.stderr)
            continue
        for build in builds:
            try:
                if _superseded(build, policy, config, facts, run_id):
                    client.cancel(build["id"])
                    print(f"Cancelled superseded build {build['id']}")
            except Exception as error:
                print(
                    f"Cloud Build reaper skipped build ({type(error).__name__}).",
                    file=sys.stderr,
                )
