# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Prove the public and dark production sandbox routes using actual serving revisions."""

from __future__ import annotations

import argparse
import json
import re
import subprocess
from typing import Any

EDGE = "sandbox-edge-gateway"
API = "consent-protocol"
PROJECT = "hushh-pda"
REGION = "us-central1"


def describe(kind: str, name: str) -> dict[str, Any]:
    # Never log service documents. They can include private deployment settings.
    return json.loads(
        subprocess.check_output(
            [
                "gcloud",
                "run",
                kind,
                "describe",
                name,
                f"--project={PROJECT}",
                f"--region={REGION}",
                "--format=json",
            ],
            timeout=45,
        )
    )


def require(ok: object, reason: str) -> None:
    if not ok:
        raise SystemExit(f"Dark sandbox isolation refused: {reason}")


def container(revision: str) -> dict[str, Any]:
    doc = describe("revisions", revision)
    require(doc["metadata"]["name"] == revision, "unexpected revision")
    require(
        any(
            c["type"] == "Ready" and c["status"] == "True"
            for c in doc["status"]["conditions"]
        ),
        "revision is not ready",
    )
    return doc["spec"]["containers"][0]


def setting(spec: dict[str, Any], key: str) -> str:
    values = [v.get("value", "") for v in spec["env"] if v["name"] == key]
    require(len(values) == 1 and values[0], f"missing or ambiguous {key}")
    return values[0]


def tagged(url: str, tag: str) -> str:
    require(
        re.fullmatch(r"https://[a-z0-9-]+\.a\.run\.app", url), "unexpected service URL"
    )
    return f"https://{tag}---{url[8:]}"


def verify(tag: str, *, public: str = "", image: str = "", candidate: str = "") -> str:
    """Return a baseline revision before staging, then only the verified tagged URL."""
    require(re.fullmatch(r"dark-[1-9][0-9]{0,14}-[1-9][0-9]{0,3}", tag), "invalid tag")
    edge = describe("services", EDGE)["status"]
    hub = describe("services", API)["status"]["url"]
    url = tagged(edge["url"], tag)
    stage_hub = tagged(hub, "stage")
    traffic = edge["traffic"]
    serving = [r for r in traffic if r.get("percent", 0)]
    require(
        len(serving) == 1 and serving[0]["percent"] == 100, "ambiguous public traffic"
    )
    live = serving[0]["revisionName"]
    require(not public or live == public, "public Edge revision changed")
    current = container(live)
    require(
        setting(current, "HUSSH_HUB_URL") == hub, "public Edge must use the live API"
    )
    require(
        setting(current, "HUSSH_SANDBOX_POOL") == "hussh-one-warm-pool",
        "unexpected public pool",
    )
    matches = [r for r in traffic if r.get("tag") == tag]
    if not public:
        require(not matches, "tag already in use")
        return live
    revision = f"{EDGE}-{tag}"
    require(
        len(matches) == 1
        and matches[0].get("revisionName") == revision
        and matches[0].get("percent", 0) == 0
        and matches[0].get("url") == url
        and revision != live,
        "candidate Edge must be tagged and receive zero public traffic",
    )
    dark = container(revision)
    require(
        setting(dark, "HUSSH_HUB_URL") == stage_hub
        and setting(dark, "HUSSH_SANDBOX_EDGE_PUBLIC_URL") == url
        and setting(dark, "HUSSH_SANDBOX_POOL") == f"one-{tag}",
        "candidate Edge routing mismatch",
    )
    if image:
        require(dark["image"] == image, "candidate Edge image mismatch")
    if candidate:
        backend = container(candidate)
        require(
            setting(backend, "HUSSH_SANDBOX_EDGE_PUBLIC_URL") == url
            and setting(backend, "HUSSH_HUB_BASE_URL") == stage_hub,
            "candidate API routing mismatch",
        )
    return url


def verify_live(*, image: str = "") -> str:
    """Prove the live public sandbox gateway points strictly to the live API and pool."""
    edge = describe("services", EDGE)["status"]
    hub = describe("services", API)["status"]["url"]
    edge_url = edge["url"]
    traffic = edge["traffic"]
    serving = [r for r in traffic if r.get("percent", 0)]
    require(
        len(serving) == 1 and serving[0]["percent"] == 100, "ambiguous public traffic"
    )
    live = serving[0]["revisionName"]
    current = container(live)
    require(
        setting(current, "HUSSH_HUB_URL") == hub, "public Edge must use the live API"
    )
    require(
        setting(current, "HUSSH_SANDBOX_POOL") == "hussh-one-warm-pool",
        "unexpected public pool",
    )
    require(
        setting(current, "HUSSH_SANDBOX_EDGE_PUBLIC_URL") == edge_url,
        "public Edge URL mismatch",
    )
    if image:
        require(current["image"] == image, "public Edge image mismatch")
    return str(live)


def verify_stage(
    document: dict[str, Any], baseline: str, candidate: str, deployed: bool
) -> None:
    traffic = document["status"]["traffic"]
    serving = [row for row in traffic if row.get("percent", 0)]
    require(
        baseline
        and len(serving) == 1
        and serving[0].get("percent") == 100
        and serving[0].get("revisionName") == baseline,
        "public serving revision changed",
    )
    if deployed:
        stage = [row for row in traffic if row.get("tag") == "stage"]
        require(
            candidate
            and candidate != baseline
            and len(stage) == 1
            and stage[0].get("revisionName") == candidate
            and stage[0].get("percent", 0) == 0,
            "stage does not identify the zero-traffic candidate",
        )


def stale_zero_traffic_tags(
    document: dict[str, Any],
    *,
    prefixes: tuple[str, ...] | list[str],
    keep_tags: tuple[str, ...] | list[str] = (),
) -> list[str]:
    """Return sorted zero-traffic tags on non-serving revisions matching prefixes."""
    traffic = (document.get("status") or {}).get("traffic") or []
    serving = {
        row.get("revisionName")
        for row in traffic
        if isinstance(row, dict) and row.get("percent", 0) and row.get("revisionName")
    }
    keep = set(keep_tags)
    stale = {
        tag
        for row in traffic
        if isinstance(row, dict)
        and not row.get("percent", 0)
        and row.get("revisionName") not in serving
        and isinstance((tag := row.get("tag")), str)
        and tag not in keep
        and any(tag.startswith(prefix) for prefix in prefixes)
    }
    return sorted(stale)


def retire_stale_tags(
    service: str,
    *,
    prefixes: tuple[str, ...] | list[str],
    keep_tags: tuple[str, ...] | list[str] = (),
) -> list[str]:
    """Remove superseded zero-traffic tags so Cloud Run retires their minScale=1 revisions."""
    require(
        bool(service) and bool(prefixes),
        "retire_stale_tags requires service and prefixes",
    )
    stale = stale_zero_traffic_tags(
        describe("services", service), prefixes=prefixes, keep_tags=keep_tags
    )
    if stale:
        subprocess.check_call(
            [
                "gcloud",
                "run",
                "services",
                "update-traffic",
                service,
                f"--project={PROJECT}",
                f"--region={REGION}",
                f"--remove-tags={','.join(stale)}",
                "--quiet",
            ],
            timeout=45,
        )
    return stale


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--live", action="store_true")
    parser.add_argument("--tag", default="")
    parser.add_argument("--public", default="")
    parser.add_argument("--image", default="")
    parser.add_argument("--candidate", default="")
    parser.add_argument("--retire-service", default="")
    parser.add_argument("--retire-prefix", action="append", default=[])
    parser.add_argument("--keep-tag", action="append", default=[])
    args = parser.parse_args()
    if args.retire_service:
        removed = retire_stale_tags(
            args.retire_service,
            prefixes=args.retire_prefix,
            keep_tags=args.keep_tag,
        )
        for tag in removed:
            print(tag)
    elif args.live:
        print(verify_live(image=args.image))
    else:
        require(args.tag, "missing --tag")
        require(
            not (args.image or args.candidate) or args.public, "missing public baseline"
        )
        print(
            verify(
                args.tag,
                public=args.public,
                image=args.image,
                candidate=args.candidate,
            )
        )
