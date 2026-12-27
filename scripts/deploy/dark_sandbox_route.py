# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Prove the public and dark production sandbox routes using actual serving revisions."""

from __future__ import annotations

import argparse
import base64
import json
import os
import re
import ssl
import subprocess
import tempfile
import urllib.request
from typing import Any

EDGE = "sandbox-edge-gateway"
API = "consent-protocol"
PROJECT = "hushh-pda"
REGION = "us-central1"
CLUSTER = "hussh-one-sandbox-prod"
SANDBOX_NAMESPACE = "hussh-agents"
SANDBOX_WARMPOOL_API = f"/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/{SANDBOX_NAMESPACE}/sandboxwarmpools"
DARK_POOL_RE = re.compile(r"^one-dark-[1-9][0-9]{0,14}-[1-9][0-9]{0,3}$")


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


def superseded_stage_tags(
    edge: dict[str, Any], api: dict[str, Any], *, tag: str, candidate: str
) -> tuple[list[str], list[str]]:
    """Name the older stage-only tags that keep superseded copies warm.

    Gateway tags starting with ``dark-`` only ever belong to a stage deploy. An API
    tag counts only when its revision was built for the stage hub, which a public
    release or its rollback never is.
    """

    def idle(document: dict[str, Any]) -> dict[str, set[str]]:
        rows = document["status"]["traffic"]
        serving = {r.get("revisionName") for r in rows if r.get("percent", 0)}
        tags: dict[str, set[str]] = {}
        for row in rows:
            if row.get("tag") and row.get("revisionName") not in serving:
                tags.setdefault(row["revisionName"], set()).add(row["tag"])
        return tags

    edges, apis = idle(edge), idle(api)
    # Match the tag, not the name: an operator can re-warm a gateway as a new revision.
    current = [name for name, tags in edges.items() if tag in tags]
    require(len(current) == 1, "current stage gateway is not tagged")
    require("stage" in apis.get(candidate, ()), "current stage API is not tagged")
    old_edges = sorted(
        t
        for name, tags in edges.items()
        if name != current[0]
        for t in tags
        if t.startswith("dark-")
    )
    stage_hub = tagged(api["status"]["url"], "stage")
    old_apis: list[str] = []
    for name, tags in apis.items():
        if name == candidate or not all(
            t.startswith("account-deletion-") for t in tags
        ):
            continue
        spec = describe("revisions", name)["spec"]["containers"][0]
        hubs = [
            v.get("value") for v in spec["env"] if v["name"] == "HUSSH_HUB_BASE_URL"
        ]
        if hubs == [stage_hub]:
            old_apis.extend(tags)
    return old_edges, sorted(old_apis)


def retire_superseded_stage(tag: str, candidate: str) -> None:
    """Untag superseded stage copies so Cloud Run scales them to zero."""
    old_edges, old_apis = superseded_stage_tags(
        describe("services", EDGE),
        describe("services", API),
        tag=tag,
        candidate=candidate,
    )
    # The old API points at the old gateway, so it goes first.
    for service, tags in ((API, old_apis), (EDGE, old_edges)):
        if tags:
            subprocess.check_call(
                [
                    "gcloud",
                    "run",
                    "services",
                    "update-traffic",
                    service,
                    f"--project={PROJECT}",
                    f"--region={REGION}",
                    f"--remove-tags={','.join(tags)}",
                    "--quiet",
                ],
                stdout=subprocess.DEVNULL,
                timeout=120,
            )
        print(f"{service}: retired {len(tags)} superseded stage tags")


def _cluster_connection() -> tuple[str, bytes, str]:
    info = json.loads(
        subprocess.check_output(
            [
                "gcloud",
                "container",
                "clusters",
                "describe",
                CLUSTER,
                f"--project={PROJECT}",
                f"--region={REGION}",
                "--format=json(endpoint,masterAuth.clusterCaCertificate)",
            ],
            timeout=45,
        )
    )
    endpoint = str(info.get("endpoint") or "").strip()
    ca_b64 = str(
        (info.get("masterAuth") or {}).get("clusterCaCertificate") or ""
    ).strip()
    require(endpoint and ca_b64, "missing sandbox cluster endpoint or CA")
    token = (os.environ.get("CLOUDSDK_AUTH_ACCESS_TOKEN") or "").strip()
    if not token:
        token = subprocess.check_output(
            ["gcloud", "auth", "print-access-token"], text=True, timeout=30
        ).strip()
    require(token, "missing cluster access token")
    return endpoint, base64.b64decode(ca_b64), token


def _k8s_request(
    endpoint: str,
    ca_pem: bytes,
    token: str,
    path: str,
    *,
    method: str = "GET",
    payload: dict[str, Any] | None = None,
) -> dict[str, Any]:
    with tempfile.NamedTemporaryFile(delete=False) as tf:
        tf.write(ca_pem)
        ca_path = tf.name
    try:
        ctx = ssl.create_default_context(cafile=ca_path)
        headers = {"Authorization": f"Bearer {token}"}
        data: bytes | None = None
        if payload is not None:
            data = json.dumps(payload).encode("utf-8")
            headers["Content-Type"] = "application/merge-patch+json"
        req = urllib.request.Request(
            f"https://{endpoint}{path}", data=data, headers=headers, method=method
        )
        with urllib.request.urlopen(req, context=ctx, timeout=30) as resp:  # noqa: S310
            return json.loads(resp.read().decode("utf-8"))
    finally:
        os.unlink(ca_path)


def superseded_dark_pools(pools: dict[str, Any], *, tag: str) -> list[str]:
    """Return older ``one-dark-*`` warm pools still holding standby replicas."""
    require(re.fullmatch(r"dark-[1-9][0-9]{0,14}-[1-9][0-9]{0,3}", tag), "invalid tag")
    current_pool = f"one-{tag}"
    names = {
        str((item.get("metadata") or {}).get("name") or "")
        for item in pools.get("items") or ()
    }
    require(current_pool in names, "current dark warm pool is missing")
    superseded: list[str] = []
    for item in pools.get("items") or ():
        name = str((item.get("metadata") or {}).get("name") or "")
        replicas = int((item.get("spec") or {}).get("replicas") or 0)
        if name != current_pool and DARK_POOL_RE.fullmatch(name) and replicas > 0:
            superseded.append(name)
    return sorted(superseded)


def retire_superseded_dark_pools(tag: str) -> list[str]:
    """Scale superseded ``one-dark-*`` warm pools to zero after dark proof passes."""
    endpoint, ca_pem, token = _cluster_connection()
    pools = _k8s_request(endpoint, ca_pem, token, SANDBOX_WARMPOOL_API)
    old_pools = superseded_dark_pools(pools, tag=tag)
    for name in old_pools:
        _k8s_request(
            endpoint,
            ca_pem,
            token,
            f"{SANDBOX_WARMPOOL_API}/{name}",
            method="PATCH",
            payload={"spec": {"replicas": 0}},
        )
    print(f"sandboxwarmpools: scaled {len(old_pools)} superseded dark pools to 0")
    return old_pools


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--live", action="store_true")
    parser.add_argument("--tag", default="")
    parser.add_argument("--public", default="")
    parser.add_argument("--image", default="")
    parser.add_argument("--candidate", default="")
    parser.add_argument("--retire-superseded", action="store_true")
    parser.add_argument("--retire-pools", action="store_true")
    args = parser.parse_args()
    if args.retire_superseded:
        require(args.tag and args.candidate, "missing --tag or --candidate")
        retire_superseded_stage(args.tag, args.candidate)
        if args.retire_pools:
            retire_superseded_dark_pools(args.tag)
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
