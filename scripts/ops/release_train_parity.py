#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Compute the 4-dimension Release Train & Environment Parity Matrix.

Enforces the bidirectional release-train discipline across Dev, UAT, and Main:
1. Code Parity: exact ahead/behind counts across dev, uat, and main, failing
   closed before upward promotion whenever upstream (uat or main) has commits
   not yet back-synced into dev.
2. Schema Parity: database migration watermarks per lane plus fail-closed
   detection of duplicate migration sequence numbers across lanes.
3. Calendar Release Trains: tracks YYYY.MM.N train tags, deployed lane tags,
   and pod release versions to recommend the next sequential train cut.
4. Runtime Capability Flags & Live Provenance (optional --live-cloud): reads
   Cloud Run service metadata (never printing secret payloads) across Dev, UAT,
   and Production to expose dark-code drift or unsafe Dev-simulation leakage.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import shutil
import ssl
import subprocess
import sys
import urllib.error
import urllib.request
from collections import defaultdict
from pathlib import Path
from typing import Any

MIGRATIONS_PREFIX = "consent-protocol/db/migrations/"
MIGRATION_RE = re.compile(r"^(\d+)_(.+)\.sql$")
TRAIN_TAG_RE = re.compile(r"^(?:v|train/)(?:20)?(\d{2})\.(0?[1-9]|1[0-2])\.(\d+)$")
RELEASE_TIMEZONE = "UTC"

_CI_SCRIPTS_DIR = str(Path(__file__).resolve().parents[1] / "ci")
if _CI_SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _CI_SCRIPTS_DIR)
import release_version_control as _rvc  # noqa: E402

TRACKED_CAPABILITY_KEYS: tuple[str, ...] = (
    "HUSSH_AGENT_SANDBOX_CUTOVER_ENABLED",
    "HUSSH_SANDBOX_EDGE_PUBLIC_URL",
    "HUSSH_POD_STORAGE_GATEWAY_GCS_BUCKET",
    "HUSSH_HOSTED_POD_TIER_ENABLED",
    "HUSSH_USER_GCP_LIVE",
    "HUSSH_USER_GCP_SUBSTRATE_APPLY",
    "HUSSH_CONSENT_PLANE_SA",
    "HUSSH_POD_FILES_ENABLED",
    "HUSSH_TRUSTED_DEVICE_ENABLED",
    "PERSONAL_AGENT_ENABLED",
    "POD_HUB_IDENTITY_AUTH_ENABLED",
    "POD_HUB_ALLOWED_SERVICE_ACCOUNT",
    "CONSENT_TOKEN_SIGNING_ALG",
    "CONSENT_ED25519_KID",
    "CONSENT_ED25519_PRIVATE_KEY",
    "CONSENT_ED25519_PUBLIC_KEYS",
    "OWNER_FEED_SIGNING_ALG",
    "OWNER_FEED_ED25519_KID",
    "OWNER_FEED_ED25519_PRIVATE_KEY",
    "OWNER_FEED_ED25519_PUBLIC_KEYS",
    "HUSSH_CUSTODY_BROKER_SEAL_KEY",
    "HUSSH_SANDBOX_IDENTITY_MASTER_KEY",
    "HUSHH_DEV_SIMULATION_ENABLED",
)

SANDBOX_CUTOVER_REQUIRED_KEYS: tuple[str, ...] = (
    "HUSSH_SANDBOX_EDGE_PUBLIC_URL",
    "PERSONAL_AGENT_ENABLED",
    "HUSSH_TRUSTED_DEVICE_ENABLED",
    "CONSENT_TOKEN_SIGNING_ALG",
    "CONSENT_ED25519_KID",
    "CONSENT_ED25519_PRIVATE_KEY",
    "CONSENT_ED25519_PUBLIC_KEYS",
    "OWNER_FEED_SIGNING_ALG",
    "OWNER_FEED_ED25519_KID",
    "OWNER_FEED_ED25519_PRIVATE_KEY",
    "OWNER_FEED_ED25519_PUBLIC_KEYS",
    "HUSSH_CUSTODY_BROKER_SEAL_KEY",
    "HUSSH_SANDBOX_IDENTITY_MASTER_KEY",
)

DEFAULT_CLOUD_LANES: dict[str, dict[str, str]] = {
    "dev": {"project": "hushh-pda-dev", "region": "us-central1"},
    "uat": {"project": "hushh-pda-uat", "region": "us-central1"},
    "production": {"project": "hushh-pda", "region": "us-central1"},
}

# Historical asymmetric back-sync merges explicitly audited and remediated via full train convergence.
REMEDIATED_ASYMMETRIC_MERGES: frozenset[str] = frozenset(
    {
        "e5632061bf0082605c89c8a000a0c262d836fa5d",
        "02068e8520bb55696aab3965463e99ed5e65eb9c",  # 26.12.4 dev superset of cherry-picked main slice, converged at e45f2316ab
        "e166c0a5bc17877db9d6dca9867699efd310aa18",  # 27.1.1 dev version kept; overlap summary count line removed on purpose in f19f7a45dc; agent-bubble.tsx only moved a type; muse-reply-blocks.test.tsx only renamed a test; zero dropped upstream fixes
    }
)

RUNTIME_SOURCE_PREFIXES: tuple[str, ...] = (
    "consent-protocol/api/",
    "consent-protocol/hushh_mcp/",
    "hushh-webapp/app/",
    "hushh-webapp/components/",
    "hushh-webapp/lib/",
    "scripts/deploy/",
)

FEATURE_PATH_RULES: tuple[tuple[str, tuple[str, ...]], ...] = (
    (
        "finance",
        (
            "hushh-webapp/components/finance/",
            "hushh-webapp/components/kai/",
            "hushh-webapp/lib/finance/",
            "hushh-webapp/lib/kai/",
            "hushh-webapp/app/kai",
            "hushh-webapp/app/one/finance",
            "hushh-webapp/app/one/kai",
        ),
    ),
    (
        "connect-feed",
        (
            "consent-protocol/api/routes/one/connections",
            "consent-protocol/hushh_mcp/services/connection",
            "hushh-webapp/components/connect",
            "hushh-webapp/lib/feed/",
            "hushh-webapp/components/feed/",
        ),
    ),
    (
        "mail-receipts",
        (
            "hushh-webapp/components/gmail/",
            "hushh-webapp/lib/mail/",
            "consent-protocol/hushh_mcp/operons/gmail",
        ),
    ),
    ("wallet", ("hushh-webapp/components/wallet", "hushh-webapp/lib/wallet")),
    (
        "browser-terminal",
        (
            "hushh-webapp/components/computer-use/",
            "consent-protocol/api/routes/one/pod_files",
            "consent-protocol/hushh_mcp/services/computer_use",
        ),
    ),
    (
        "hosting-sandbox",
        (
            "consent-protocol/hushh_mcp/services/pooled_sandbox",
            "consent-protocol/hushh_mcp/services/personal_agent",
            "hushh-webapp/lib/one/owner-cloud",
            "hushh-webapp/lib/services/owner-pod-endpoint",
            "hushh-webapp/components/profile/agent-settings",
            "hushh-webapp/components/connections/byoc",
        ),
    ),
    (
        "one-chat",
        ("hushh-webapp/components/agent/", "consent-protocol/hushh_mcp/one_adk/"),
    ),
    (
        "location-sos",
        (
            "hushh-webapp/components/one-location/",
            "consent-protocol/api/routes/one/location",
            "consent-protocol/hushh_mcp/operons/location",
        ),
    ),
    (
        "vault-identity",
        (
            "consent-protocol/hushh_mcp/services/vault_keys",
            "consent-protocol/hushh_mcp/services/trusted_device",
            "hushh-webapp/lib/vault/",
            "consent-protocol/hushh_mcp/services/phone",
        ),
    ),
    (
        "release-governance",
        (
            "scripts/deploy/",
            "scripts/ops/",
            "scripts/ci/",
            ".agents/skills/release-train-parity",
            ".agents/workflows/release-train-parity",
        ),
    ),
)


def _git(repo_root: Path, args: list[str], *, check: bool = True) -> str:
    proc = subprocess.run(  # noqa: S603 - repository-controlled git inspection
        ["git", "-C", str(repo_root), *args],
        text=True,
        capture_output=True,
        check=False,
    )
    if check and proc.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed: {proc.stderr.strip()}")
    return proc.stdout


def _rev_exists(repo_root: Path, ref: str) -> bool:
    proc = subprocess.run(  # noqa: S603 - repository-controlled git inspection
        [
            "git",
            "-C",
            str(repo_root),
            "rev-parse",
            "--verify",
            "--quiet",
            f"{ref}^{{commit}}",
        ],
        text=True,
        capture_output=True,
        check=False,
    )
    return proc.returncode == 0


def _commits_between(
    repo_root: Path, base_ref: str, head_ref: str, *, limit: int = 10
) -> dict[str, Any]:
    raw_count = _git(
        repo_root,
        ["rev-list", "--no-merges", "--count", f"{base_ref}..{head_ref}"],
    ).strip()
    count = int(raw_count or "0")
    sample_raw = _git(
        repo_root,
        [
            "log",
            "--no-merges",
            f"-n{limit}",
            "--date=short",
            "--pretty=format:%ad %h %s",
            f"{base_ref}..{head_ref}",
        ],
    ).strip()
    samples = (
        [line for line in sample_raw.splitlines() if line.strip()] if sample_raw else []
    )
    return {"count": count, "samples": samples}


def _tree_blobs(repo_root: Path, rev: str) -> dict[str, str]:
    raw = _git(repo_root, ["ls-tree", "-r", rev], check=False)
    blobs: dict[str, str] = {}
    for line in raw.splitlines():
        if "\t" not in line:
            continue
        meta, path = line.split("\t", 1)
        parts = meta.split()
        if len(parts) >= 3:
            blobs[path] = parts[2]
    return blobs


def _is_ancestor(repo_root: Path, ancestor: str, descendant: str) -> bool:
    proc = subprocess.run(  # noqa: S603 - repository-controlled git inspection
        [
            "git",
            "-C",
            str(repo_root),
            "merge-base",
            "--is-ancestor",
            ancestor,
            descendant,
        ],
        text=True,
        capture_output=True,
        check=False,
    )
    return proc.returncode == 0


def _ort_symmetric_merge_blobs(
    repo_root: Path, p1: str, p2: str
) -> tuple[dict[str, str], set[str]]:
    """Compute git's true symmetric `ort` merge tree (handling criss-cross merge bases)."""
    proc = subprocess.run(  # noqa: S603 - repository-controlled git merge-tree check
        ["git", "-C", str(repo_root), "merge-tree", "--write-tree", p1, p2],
        text=True,
        capture_output=True,
        check=False,
    )
    lines = (proc.stdout or "").splitlines()
    if not lines:
        return {}, set()
    tree_sha = lines[0].strip()
    if len(tree_sha) != 40 or any(ch not in "0123456789abcdef" for ch in tree_sha):
        return {}, set()
    conflicted: set[str] = set()
    for line in lines[1:]:
        if not line.strip():
            break
        if "\t" in line:
            conflicted.add(line.split("\t", 1)[1].strip())
    return _tree_blobs(repo_root, tree_sha), conflicted


_GRAPH_MIRRORS = tuple(
    prefix + "contracts/kai/one-capability-graph.v1.json"
    for prefix in ("", "hushh-webapp/", "consent-protocol/")
)


def _graph_blob(repo: Path, ref: str) -> str:
    rows = _git(repo, ["ls-tree", "-l", ref, "--", *_GRAPH_MIRRORS]).splitlines()
    if len(rows) != len(_GRAPH_MIRRORS):
        raise ValueError("missing graph mirror")
    blobs = set()
    for row in rows:
        mode, kind, blob, size, path = row.split()
        if (mode, kind) != ("100644", "blob") or path not in _GRAPH_MIRRORS or int(size) > 4 << 20:
            raise ValueError("invalid graph mirror")
        blobs.add(blob)
    (blob,) = blobs
    return blob


def _graph_nodes(graph: dict[str, Any]) -> dict[str, str]:
    # Strict subset of generate_capability_graph._semantic_index. Parity runs
    # with stdlib Python, without importing the backend or hydrating settings.
    revision = graph["revision"]
    history = graph["workflow_revision_compatibility"]
    if (
        graph["schema_version"] != "one.capability_graph.v1"
        or graph["generator"] != "consent-protocol/scripts/generate_capability_graph.py"
        or not isinstance(graph["compiler_version"], str)
        or not graph["compiler_version"]
        or graph["mcp_compatible"] is not True
        or not re.fullmatch("[0-9a-f]{16}", revision)
        or graph["source_revision"] != revision
        or history["current_graph_revision"] != revision
        or history["schema_version"] != "one.workflow_revision_compatibility.v1"
        or not isinstance(history["workflows"], list)
        or not isinstance(graph["platform_projections"], dict)
        or not isinstance(graph["model_projections"], dict)
        or not isinstance(graph["source_digests"], dict)
        or not graph["source_digests"]
        or not all(
            re.fullmatch("[0-9a-f]{64}", value) for value in graph["source_digests"].values()
        )
    ):
        raise ValueError("invalid graph envelope")
    nodes: dict[str, str] = {}
    for collection, kind in (
        ("actions", "action"),
        ("workflows", "service_onboarding"),
        ("services", "service"),
        ("screens", "screen"),
        ("entities", "entity"),
        ("render_surfaces", "render_surface"),
    ):
        if not isinstance(graph[collection], list) or not graph[collection]:
            raise ValueError("invalid graph collection")
        for node in graph[collection]:
            key = node["capability_id"]
            name = f"{collection}:{key}"
            if (
                node["kind"] != kind
                or not isinstance(key, str)
                or not key
                or key.strip() != key
                or name in nodes
            ):
                raise ValueError("ambiguous capability")
            nodes[name] = json.dumps(node, sort_keys=True)
    for key, brain in graph["model_projections"].items():
        if not key.strip() or not isinstance(brain, dict):
            raise ValueError("invalid service projection")
        nodes[f"brains:{key}"] = json.dumps(brain, sort_keys=True)
    return nodes


def _proven_train_comparison(repo: Path, base: str, dev: str, upstream: str, merge: str) -> bool:
    """Prove an additions-only train comparison against its actual first parent."""
    try:
        # A train integrates the common Dev commit onto the prior lane tip,
        # then lands unchanged via a two-parent PR merge on that same tip.
        prior, train = _git(repo, ["show", "-s", "--format=%P", upstream]).split()
        if _git(repo, ["show", "-s", "--format=%P", train]).split() != [prior, base]:
            return False
        if _git(repo, ["show", "-s", "--format=%P", merge]).split() != [dev, upstream]:
            return False
        retained = _graph_blob(repo, base)
        incoming = _graph_blob(repo, train)
        if (
            retained != _graph_blob(repo, dev)
            or retained != _graph_blob(repo, merge)
            or incoming != _graph_blob(repo, upstream)
        ):
            return False

        def contents(blob: str) -> bytes:
            return subprocess.check_output(  # noqa: S603 - bounded Git blob from ls-tree
                ["git", "-C", str(repo), "cat-file", "blob", blob], stderr=subprocess.PIPE
            )

        def read(blob: str) -> dict[str, Any]:
            raw = contents(blob)
            graph = json.loads(raw)
            canonical = json.dumps(graph, sort_keys=True, indent=2, allow_nan=False) + "\n"
            if not isinstance(graph, dict) or canonical.encode() != raw:
                raise ValueError("non-canonical graph")
            return graph

        previous = read(_graph_blob(repo, prior))
        current = read(retained)
        before, after = _graph_nodes(previous), _graph_nodes(current)
        if previous["revision"] == current["revision"] or not before.items() < after.items():
            return False
        zero = dict.fromkeys(
            ("added", "removed", "changed", "breaking", "compatible", "deprecated", "migrated"), []
        )
        if any(g["semantic_diff"] != {**zero, "from_revision": None} for g in (previous, current)):
            return False
        # Reconstruct the complete upstream artifact. No other byte, including
        # workflow compatibility and source digests, may differ from Dev.
        current["semantic_diff"] = {
            **zero,
            "from_revision": previous["revision"],
            "added": sorted(after.keys() - before.keys()),
        }
        return (json.dumps(current, indent=2, sort_keys=True) + "\n").encode() == contents(incoming)
    except (KeyError, TypeError, ValueError, RuntimeError, subprocess.CalledProcessError):
        return False


def compute_merge_fidelity(
    repo_root: Path,
    *,
    dev_ref: str,
    uat_ref: str,
    main_ref: str,
) -> dict[str, Any]:
    """Detect asymmetric ('-X ours') cross-lane merges that silently discard upstream changes."""
    merges_raw = _git(
        repo_root,
        ["log", "--merges", "-n25", "--format=%H %P %s", dev_ref],
        check=False,
    )
    violations: list[dict[str, Any]] = []
    verified_comparisons: list[str] = []
    checked = 0
    for line in merges_raw.splitlines():
        parts = line.strip().split(" ", 3)
        if len(parts) < 3:
            continue
        merge_sha, p1, p2 = parts[0], parts[1], parts[2]
        subject = parts[3] if len(parts) > 3 else ""
        if merge_sha in REMEDIATED_ASYMMETRIC_MERGES:
            continue
        # Only audit upstream back-sync merges where P2 comes from uat or main.
        if not (
            _is_ancestor(repo_root, p2, uat_ref)
            or _is_ancestor(repo_root, p2, main_ref)
        ):
            continue
        # Skip fast-forward-equivalent or trivial same-base merges.
        mb = _git(repo_root, ["merge-base", p1, p2], check=False).strip()
        if not mb or mb == p2 or mb == p1:
            continue
        checked += 1
        t_mb = _tree_blobs(repo_root, mb)
        t_p1 = _tree_blobs(repo_root, p1)
        t_p2 = _tree_blobs(repo_root, p2)
        t_m = _tree_blobs(repo_root, merge_sha)
        t_ort, ort_conflicted = _ort_symmetric_merge_blobs(repo_root, p1, p2)

        only_upstream_dropped: list[str] = []
        dual_runtime_touched = 0
        dual_runtime_kept_ours = 0
        for path, bp2 in t_p2.items():
            bmb = t_mb.get(path)
            bp1 = t_p1.get(path)
            bm = t_m.get(path)
            if bp2 == bmb:
                continue
            if bp1 == bmb and bm == bp1 and bm != bp2:
                only_upstream_dropped.append(path)
            elif (
                bp1 != bmb
                and bp1 != bp2
                and any(path.startswith(pfx) for pfx in RUNTIME_SOURCE_PREFIXES)
            ):
                if bm == bp1 and path not in ort_conflicted and t_ort.get(path) == bp1:
                    continue
                dual_runtime_touched += 1
                if bm == bp1:
                    dual_runtime_kept_ours += 1

        if (
            set(only_upstream_dropped) == set(_GRAPH_MIRRORS)
            and _proven_train_comparison(repo_root, mb, p1, p2, merge_sha)
        ):
            verified_comparisons.append(merge_sha)
            only_upstream_dropped.clear()
        if only_upstream_dropped or (
            dual_runtime_touched >= 3 and dual_runtime_kept_ours == dual_runtime_touched
        ):
            violations.append(
                {
                    "merge_sha": merge_sha[:10],
                    "subject": subject,
                    "only_upstream_dropped": only_upstream_dropped[:10],
                    "dual_runtime_touched": dual_runtime_touched,
                    "dual_runtime_kept_ours": dual_runtime_kept_ours,
                }
            )
    return {
        "checked_backsync_merges": checked,
        "verified_train_graph_comparisons": verified_comparisons,
        "violation_count": len(violations),
        "violations": violations,
    }


def _classify_feature_domain(files: list[str]) -> str:
    for domain, prefixes in FEATURE_PATH_RULES:
        if any(any(f.startswith(pfx) for pfx in prefixes) for f in files):
            return domain
    return "core-platform"


def compute_release_manifest(
    repo_root: Path,
    *,
    base_ref: str,
    head_ref: str,
    limit: int = 40,
) -> dict[str, Any]:
    """Group candidate commits between base_ref and head_ref by feature domain and author."""
    log_raw = _git(
        repo_root,
        [
            "log",
            "--no-merges",
            f"-n{limit}",
            "--format=%H%x09%an%x09%ad%x09%s",
            "--date=short",
            f"{base_ref}..{head_ref}",
        ],
        check=False,
    )
    by_feature: dict[str, list[dict[str, str]]] = defaultdict(list)
    authors: set[str] = set()
    total = 0
    for line in log_raw.splitlines():
        if not line.strip():
            continue
        parts = line.split("\t", 3)
        if len(parts) < 4:
            continue
        sha, author, date_str, subject = parts
        files_raw = _git(
            repo_root,
            ["diff-tree", "--no-commit-id", "--name-only", "-r", sha],
            check=False,
        )
        files = [f.strip() for f in files_raw.splitlines() if f.strip()]
        domain = _classify_feature_domain(files)
        authors.add(author)
        total += 1
        by_feature[domain].append(
            {
                "sha": sha[:10],
                "author": author,
                "date": date_str,
                "subject": subject,
            }
        )
    return {
        "total_sampled": total,
        "authors": sorted(authors),
        "features": {k: v for k, v in sorted(by_feature.items())},
    }


def _list_migrations(repo_root: Path, ref: str) -> dict[str, dict[str, Any]]:
    raw = _git(
        repo_root,
        ["ls-tree", "-r", ref, MIGRATIONS_PREFIX],
        check=False,
    )
    entries: dict[str, dict[str, Any]] = {}
    for line in raw.splitlines():
        if not line.strip():
            continue
        meta, rel_path = line.split("\t", 1)
        parts = meta.split()
        blob_sha = parts[2] if len(parts) >= 3 else ""
        if not rel_path.startswith(MIGRATIONS_PREFIX):
            continue
        name = rel_path[len(MIGRATIONS_PREFIX) :]
        if "/" in name:
            # Skip parked/rollback subtrees; only canonical root migrations count.
            continue
        match = MIGRATION_RE.match(name)
        if not match:
            continue
        seq = int(match.group(1))
        entries[name] = {"seq": seq, "name": name, "blob": blob_sha}
    return entries


def compute_schema_parity(
    repo_root: Path,
    *,
    dev_ref: str,
    uat_ref: str,
    main_ref: str,
) -> dict[str, Any]:
    lane_migrations = {
        "dev": _list_migrations(repo_root, dev_ref),
        "uat": _list_migrations(repo_root, uat_ref),
        "main": _list_migrations(repo_root, main_ref),
    }

    watermarks: dict[str, int] = {}
    by_seq: dict[int, dict[str, list[dict[str, Any]]]] = defaultdict(
        lambda: defaultdict(list)
    )
    for lane, items in lane_migrations.items():
        watermarks[lane] = max((item["seq"] for item in items.values()), default=0)
        for item in items.values():
            by_seq[item["seq"]][lane].append(item)

    collisions: list[dict[str, Any]] = []
    for seq in sorted(by_seq):
        lane_map = by_seq[seq]
        unique_names = {item["name"] for items in lane_map.values() for item in items}
        unique_blobs = {item["blob"] for items in lane_map.values() for item in items}
        if len(unique_names) > 1 or len(unique_blobs) > 1:
            collisions.append(
                {
                    "seq": seq,
                    "kind": "duplicate_sequence_number"
                    if len(unique_names) > 1
                    else "divergent_sql_body",
                    "lanes": {
                        lane: [item["name"] for item in items]
                        for lane, items in sorted(lane_map.items())
                    },
                }
            )

    dev_names = set(lane_migrations["dev"])
    uat_names = set(lane_migrations["uat"])
    main_names = set(lane_migrations["main"])

    return {
        "watermarks": watermarks,
        "dev_only": sorted(dev_names - uat_names),
        "uat_only_not_in_dev": sorted(uat_names - dev_names),
        "main_only_not_in_dev": sorted(main_names - dev_names),
        "collisions": collisions,
        "collision_count": len(collisions),
    }


def _read_pod_release_version(repo_root: Path, ref: str) -> str:
    raw = _git(repo_root, ["show", f"{ref}:deploy/pod-release.json"], check=False)
    if not raw.strip():
        return ""
    try:
        payload = json.loads(raw)
        return str(payload.get("version") or "")
    except json.JSONDecodeError:
        return ""


def compute_calendar_trains(
    repo_root: Path,
    *,
    dev_ref: str,
    uat_ref: str,
    main_ref: str,
    now_utc: dt.datetime | None = None,
) -> dict[str, Any]:
    tags_raw = _git(repo_root, ["tag", "--sort=-creatordate"], check=False)
    tags = [line.strip() for line in tags_raw.splitlines() if line.strip()]

    latest_deployed: dict[str, str] = {}
    for lane, prefix in (
        ("dev", "deployed/dev/"),
        ("uat", "deployed/uat/"),
        ("production", "deployed/production"),
    ):
        for tag in tags:
            if tag.startswith(prefix):
                latest_deployed[lane] = tag
                break
        else:
            latest_deployed[lane] = ""

    now = (now_utc or dt.datetime.now(dt.timezone.utc)).astimezone(dt.timezone.utc)
    latest_train_tag = ""
    for tag in tags:
        if _rvc.parse_release_tag(tag) is not None:
            latest_train_tag = tag
            break

    pod_versions = {
        "dev": _read_pod_release_version(repo_root, dev_ref),
        "uat": _read_pod_release_version(repo_root, uat_ref),
        "main": _read_pod_release_version(repo_root, main_ref),
    }

    # Combine git tags with any same-month legacy or canonical pod-release floor.
    synthetic_tags = list(tags)
    legacy_pod_re = re.compile(r"^20(\d{2})\.(0?[1-9]|1[0-2])-[a-z]+\.(\d+)$")
    canonical_pod_re = re.compile(
        r"^([1-9][0-9]\.(?:[1-9]|1[0-2])\.[1-9][0-9]{0,3})(?:-dev\.[1-9][0-9]*)?$"
    )
    for version in pod_versions.values():
        m_legacy = legacy_pod_re.match(version)
        if m_legacy:
            synthetic_tags.append(
                f"train/{int(m_legacy.group(1))}.{int(m_legacy.group(2))}.{int(m_legacy.group(3))}"
            )
            continue
        m_canon = canonical_pod_re.match(version)
        if m_canon:
            synthetic_tags.append(f"v{m_canon.group(1)}")

    next_ver = _rvc.next_yymn_version(synthetic_tags, today=now.date())
    next_train = str(next_ver)

    return {
        "release_timezone": RELEASE_TIMEZONE,
        "latest_train_tag": latest_train_tag,
        "recommended_next_train": next_train,
        "recommended_tag": next_ver.train_tag,
        "recommended_git_tag": next_ver.git_tag,
        "recommended_android_version_code": _rvc.compute_android_version_code(next_ver),
        "latest_deployed_tags": latest_deployed,
        "pod_release_versions": pod_versions,
    }


def compute_version_parity(
    repo_root: Path,
    *,
    dev_ref: str,
    uat_ref: str,
    main_ref: str,
) -> dict[str, Any]:
    """Audit uniform YY.M.N version parity across Web, Backend, Pod, iOS, and Android per lane."""
    lanes: dict[str, Any] = {}
    drift_errors: list[str] = []
    for lane, ref in (("dev", dev_ref), ("uat", uat_ref), ("main", main_ref)):
        report = _rvc.verify_version_parity_at_ref(repo_root, ref)
        lanes[lane] = {
            "canonical_present": report["canonical_present"],
            "canonical_version": report["canonical_version"],
            "release_timezone": report.get("release_timezone", ""),
            "expected_android_version_code": report["expected_android_version_code"],
            "ok": report["ok"],
            "error_count": len(report["errors"]),
            "errors": report["errors"],
        }
        # Only fail closed for internal surface drift on lanes that have adopted config/release-version.json.
        if report["canonical_present"] and not report["ok"]:
            for err in report["errors"]:
                drift_errors.append(f"Version parity on {lane}: {err}")
    return {
        "release_timezone": RELEASE_TIMEZONE,
        "lanes": lanes,
        "drift_errors": drift_errors,
    }


def _resolve_gcloud_bin(env: dict[str, str]) -> str:
    found = shutil.which("gcloud", path=env.get("PATH"))
    if found:
        return found
    for candidate in (
        Path.home() / "google-cloud-sdk" / "bin" / "gcloud",
        Path("/opt/homebrew/bin/gcloud"),
        Path("/usr/local/bin/gcloud"),
    ):
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate)
    return "gcloud"


def _describe_cloud_run_resource(
    *,
    project: str,
    region: str,
    kind: str,
    name: str,
    env: dict[str, str],
) -> dict[str, Any] | None:
    proc = subprocess.run(  # noqa: S603 - read-only gcloud describe
        [
            _resolve_gcloud_bin(env),
            "run",
            kind,
            "describe",
            name,
            f"--project={project}",
            f"--region={region}",
            "--format=json",
        ],
        text=True,
        capture_output=True,
        check=False,
        env=env,
    )
    if proc.returncode != 0:
        return None
    try:
        return json.loads(proc.stdout)
    except json.JSONDecodeError:
        return None


def _describe_cloud_run_service(
    *, project: str, region: str, service: str, env: dict[str, str]
) -> dict[str, Any] | None:
    """Resolve immutable revision specs. The service template can be a zero-traffic deploy."""

    def describe(kind: str, name: str) -> dict[str, Any] | None:
        return _describe_cloud_run_resource(
            project=project, region=region, env=env, kind=kind, name=name
        )

    doc = describe("services", service)
    if not doc:
        return None
    status = doc.get("status") or {}
    traffic = status.get("traffic") or []
    active = [entry for entry in traffic if entry.get("percent", 0)]
    staged = [entry for entry in traffic if entry.get("tag") == "stage"]
    if len(active) != 1 or active[0]["percent"] != 100 or len(staged) > 1:
        targets = ", ".join(
            f"{t.get('revisionName', '?')}={t.get('percent', 0)}%" for t in traffic
        )
        raise ValueError(f"unresolved or split traffic ({targets or 'no targets'})")

    def revision(target: dict[str, Any]) -> dict[str, Any]:
        name = target.get("revisionName")
        frozen = describe("revisions", name) if name else None
        if not frozen or (frozen.get("metadata") or {}).get("name") != name:
            raise ValueError(f"cannot resolve revision {name or 'unknown'}")
        return frozen

    live = revision(active[0])
    resolved = {
        "url": status.get("url"),
        "servingRevisionName": active[0]["revisionName"],
    }
    if staged:
        stage = live if staged[0] == active[0] else revision(staged[0])
        resolved["stage"] = {
            "revision": staged[0]["revisionName"],
            "commit_sha": _deploy_sha(stage),
            "percent": staged[0].get("percent", 0),
        }
    return {"status": resolved, "spec": {"template": live}}


def _deploy_sha(revision: dict[str, Any]) -> str:
    labels = (revision.get("metadata") or {}).get("labels") or {}
    return str(labels.get("deploy-sha") or labels.get("commit-sha") or "")


def parse_cloud_run_capabilities(service_doc: dict[str, Any] | None) -> dict[str, Any]:
    if not service_doc:
        return {
            "present": False,
            "revision": "",
            "commit_sha": "",
            "flags": {key: "absent" for key in TRACKED_CAPABILITY_KEYS},
        }
    status = service_doc.get("status") or {}
    template = (service_doc.get("spec") or {}).get("template") or {}
    spec = template.get("spec") or {}
    containers = spec.get("containers") or [{}]
    env_list = containers[0].get("env") or []
    env_map: dict[str, str] = {}
    for entry in env_list:
        name = str(entry.get("name") or "")
        if not name:
            continue
        if "value" in entry:
            env_map[name] = str(entry["value"])
        else:
            env_map[name] = "<secret>"
    flags = {key: env_map.get(key, "absent") for key in TRACKED_CAPABILITY_KEYS}
    return {
        "present": True,
        "revision": str(status.get("servingRevisionName") or ""),
        "commit_sha": _deploy_sha(template),
        "stage": status.get("stage"),
        "flags": flags,
    }


def _ssl_context() -> ssl.SSLContext:
    try:
        import certifi  # type: ignore[import-not-found]

        return ssl.create_default_context(cafile=certifi.where())
    except Exception:  # noqa: BLE001 - fall back to OS trust store
        return ssl.create_default_context()


def _default_http_probe(url: str) -> tuple[int, dict[str, Any]]:
    req = urllib.request.Request(url, headers={"Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=4.0, context=_ssl_context()) as resp:  # noqa: S310 - Cloud Run HTTPS health/verification URLs
            raw = resp.read(65536).decode("utf-8", errors="replace")
            try:
                body = json.loads(raw) if raw.strip() else {}
            except json.JSONDecodeError:
                body = {}
            return int(resp.status), body if isinstance(body, dict) else {}
    except urllib.error.HTTPError as exc:
        return int(exc.code), {}
    except Exception:  # noqa: BLE001 - network failure fails closed as status 0
        return 0, {}


def _is_truthy_flag(value: Any) -> bool:
    return str(value or "").strip().lower() in ("1", "true", "yes", "on")


def _extract_env_names(service_doc: dict[str, Any] | None) -> set[str]:
    if not service_doc:
        return set()
    spec = ((service_doc.get("spec") or {}).get("template") or {}).get("spec") or {}
    containers = spec.get("containers") or [{}]
    env_list = containers[0].get("env") or []
    return {str(entry.get("name") or "") for entry in env_list if entry.get("name")}


def evaluate_lane_capability_closure(
    *,
    lane_name: str,
    backend_doc: dict[str, Any] | None,
    edge_doc: dict[str, Any] | None,
    backend_flags: dict[str, str],
    http_prober: Any = None,
) -> list[str]:
    violations: list[str] = []
    probe = http_prober or _default_http_probe

    if lane_name in ("uat", "production"):
        for forbidden_key in (
            "HUSHH_DEV_SIMULATION_ENABLED",
            "POD_HUB_ALLOWED_SERVICE_ACCOUNT",
            "HUSSH_USER_GCP_LIVE",
            "HUSSH_USER_GCP_SUBSTRATE_APPLY",
        ):
            val = str(backend_flags.get(forbidden_key, "absent")).strip()
            if val.lower() not in ("absent", "", "false", "0"):
                violations.append(
                    f"{forbidden_key} must never be active on {lane_name} (found {val})"
                )

    cutover_active = _is_truthy_flag(
        backend_flags.get("HUSSH_AGENT_SANDBOX_CUTOVER_ENABLED", "absent")
    )
    if cutover_active:
        for req_key in SANDBOX_CUTOVER_REQUIRED_KEYS:
            val = str(backend_flags.get(req_key, "absent")).strip()
            if val.lower() in ("absent", "", "false", "0"):
                violations.append(
                    f"Capability closure on {lane_name}: Confidential Sandbox requires {req_key} (found {val})"
                )
        if lane_name != "dev" and not _is_truthy_flag(
            backend_flags.get("POD_HUB_IDENTITY_AUTH_ENABLED", "absent")
        ):
            violations.append(
                f"Capability closure on {lane_name}: Confidential Sandbox requires POD_HUB_IDENTITY_AUTH_ENABLED=true"
            )
        if not edge_doc:
            violations.append(
                f"Capability closure on {lane_name}: sandbox-edge-gateway service is missing"
            )
        else:
            edge_env_names = _extract_env_names(edge_doc)
            if edge_env_names:
                for edge_req in (
                    "CONSENT_ED25519_PUBLIC_KEYS",
                    "OWNER_FEED_ED25519_PUBLIC_KEYS",
                ):
                    if edge_req not in edge_env_names:
                        violations.append(
                            f"Capability closure on {lane_name}: sandbox-edge-gateway missing {edge_req}"
                        )
            edge_url = str(((edge_doc.get("status") or {}).get("url") or "")).rstrip(
                "/"
            )
            if edge_url:
                edge_code, _ = probe(f"{edge_url}/health")
                if edge_code != 200:
                    violations.append(
                        f"Capability closure on {lane_name}: sandbox-edge-gateway /health returned {edge_code}"
                    )

        hub_url = str(
            (((backend_doc or {}).get("status") or {}).get("url") or "")
        ).rstrip("/")
        if hub_url:
            vk_code, vk_body = probe(
                f"{hub_url}/api/one/personal-agent/verification-keys"
            )
            expected_kid = str(backend_flags.get("CONSENT_ED25519_KID", "")).strip()
            keys_map = vk_body.get("keys") if isinstance(vk_body, dict) else None
            if (
                vk_code != 200
                or not isinstance(keys_map, dict)
                or (expected_kid and expected_kid not in keys_map)
            ):
                violations.append(
                    f"Capability closure on {lane_name}: verification-keys endpoint returned {vk_code} or lacked {expected_kid}"
                )
    else:
        edge_flag = str(
            backend_flags.get("HUSSH_SANDBOX_EDGE_PUBLIC_URL", "absent")
        ).strip()
        if edge_flag.lower() not in ("absent", ""):
            violations.append(
                f"Capability closure on {lane_name}: HUSSH_SANDBOX_EDGE_PUBLIC_URL set while sandbox cutover is off"
            )
        hub_url = str(
            (((backend_doc or {}).get("status") or {}).get("url") or "")
        ).rstrip("/")
        if hub_url:
            h_code, _ = probe(f"{hub_url}/health")
            if h_code != 200:
                violations.append(
                    f"Capability closure on {lane_name}: backend /health returned {h_code}"
                )
    return violations


def collect_live_cloud_parity(
    *,
    lanes: dict[str, dict[str, str]] | None = None,
    fetcher: Any = None,
    http_prober: Any = None,
) -> dict[str, Any]:
    lane_cfg = lanes or DEFAULT_CLOUD_LANES
    env = dict(os.environ)
    env["CLOUDSDK_CORE_DISABLE_PROMPTS"] = "1"
    if not env.get("CLOUDSDK_AUTH_ACCESS_TOKEN") and fetcher is None:
        tok_proc = subprocess.run(  # noqa: S603 - read-only ADC token fetch
            [
                _resolve_gcloud_bin(env),
                "auth",
                "application-default",
                "print-access-token",
            ],
            text=True,
            capture_output=True,
            check=False,
            env=env,
        )
        if tok_proc.returncode == 0 and tok_proc.stdout.strip():
            env["CLOUDSDK_AUTH_ACCESS_TOKEN"] = tok_proc.stdout.strip()

    describe = fetcher or (
        lambda project, region, service: _describe_cloud_run_service(
            project=project, region=region, service=service, env=env
        )
    )

    result: dict[str, Any] = {"lanes": {}, "safety_violations": []}
    for lane_name, cfg in lane_cfg.items():
        project = cfg["project"]
        region = cfg["region"]
        errors: list[str] = []
        docs: dict[str, dict[str, Any] | None] = {}
        for name in ("consent-protocol", "hushh-webapp", "sandbox-edge-gateway"):
            try:
                docs[name] = describe(project, region, name)
            except ValueError as exc:
                errors.append(f"Cloud Run on {lane_name}: {name} {exc}")
                docs[name] = None
        backend_doc = docs["consent-protocol"]
        webapp_doc = docs["hushh-webapp"]
        edge_doc = docs["sandbox-edge-gateway"]
        backend_caps = parse_cloud_run_capabilities(backend_doc)
        webapp_caps = parse_cloud_run_capabilities(webapp_doc)
        edge_present = bool(edge_doc)
        lane_violations = evaluate_lane_capability_closure(
            lane_name=lane_name,
            backend_doc=backend_doc,
            edge_doc=edge_doc,
            backend_flags=backend_caps["flags"],
            http_prober=http_prober,
        )
        for name, caps in (
            ("consent-protocol", backend_caps),
            ("hushh-webapp", webapp_caps),
        ):
            if not caps["revision"]:
                errors.append(
                    f"Cloud Run on {lane_name}: {name} serving revision unknown"
                )
            elif not re.fullmatch(r"[0-9a-f]{40}", caps["commit_sha"]):
                errors.append(f"Cloud Run on {lane_name}: {name} missing deploy SHA")
            stage = caps.get("stage")
            if stage and not re.fullmatch(r"[0-9a-f]{40}", stage["commit_sha"]):
                errors.append(
                    f"Cloud Run on {lane_name}: {name} stage missing deploy SHA"
                )
        lane_violations.extend(errors)
        lane_summary = {
            "project": project,
            "backend_stage": backend_caps.get("stage"),
            "backend_revision": backend_caps["revision"],
            "backend_commit_sha": backend_caps["commit_sha"],
            "webapp_stage": webapp_caps.get("stage"),
            "webapp_revision": webapp_caps["revision"],
            "webapp_commit_sha": webapp_caps["commit_sha"],
            "sandbox_edge_gateway_present": edge_present,
            "flags": backend_caps["flags"],
            "closure_ok": len(lane_violations) == 0,
        }
        result["lanes"][lane_name] = lane_summary
        result["safety_violations"].extend(lane_violations)
    return result


def build_parity_report(
    repo_root: Path,
    *,
    dev_ref: str = "origin/dev",
    uat_ref: str = "origin/uat",
    main_ref: str = "origin/main",
    include_live_cloud: bool = False,
    require_clean_upstream: bool = False,
    require_serving_parity: bool = False,
    live_cloud_fetcher: Any = None,
    live_http_prober: Any = None,
    now_utc: dt.datetime | None = None,
) -> dict[str, Any]:
    for label, ref in (("dev", dev_ref), ("uat", uat_ref), ("main", main_ref)):
        if not _rev_exists(repo_root, ref):
            raise RuntimeError(f"Required git ref for {label} not found: {ref}")

    code_parity = {
        "refs": {
            "dev": _git(repo_root, ["rev-parse", "--short=10", dev_ref]).strip(),
            "uat": _git(repo_root, ["rev-parse", "--short=10", uat_ref]).strip(),
            "main": _git(repo_root, ["rev-parse", "--short=10", main_ref]).strip(),
        },
        "uat_ahead_of_dev": _commits_between(repo_root, dev_ref, uat_ref),
        "main_ahead_of_dev": _commits_between(repo_root, dev_ref, main_ref),
        "main_ahead_of_uat": _commits_between(repo_root, uat_ref, main_ref),
        "dev_ahead_of_uat": _commits_between(repo_root, uat_ref, dev_ref),
    }
    merge_fidelity = compute_merge_fidelity(
        repo_root, dev_ref=dev_ref, uat_ref=uat_ref, main_ref=main_ref
    )
    release_manifest = compute_release_manifest(
        repo_root, base_ref=uat_ref, head_ref=dev_ref
    )
    schema_parity = compute_schema_parity(
        repo_root, dev_ref=dev_ref, uat_ref=uat_ref, main_ref=main_ref
    )
    trains = compute_calendar_trains(
        repo_root, dev_ref=dev_ref, uat_ref=uat_ref, main_ref=main_ref, now_utc=now_utc
    )
    version_parity = compute_version_parity(
        repo_root, dev_ref=dev_ref, uat_ref=uat_ref, main_ref=main_ref
    )

    blockers: list[str] = []
    blockers.extend(version_parity["drift_errors"])
    if merge_fidelity["violation_count"] > 0:
        for viol in merge_fidelity["violations"]:
            blockers.append(
                f"Asymmetric merge fidelity violation in {viol['merge_sha']} ({viol['subject']}): "
                f"dropped upstream changes (only_upstream_dropped={len(viol['only_upstream_dropped'])}, "
                f"dual_runtime_kept_ours={viol['dual_runtime_kept_ours']}/{viol['dual_runtime_touched']})"
            )
    if schema_parity["collision_count"] > 0:
        for col in schema_parity["collisions"]:
            blockers.append(
                f"Migration sequence collision at {col['seq']} ({col['kind']}): {col['lanes']}"
            )
    if require_clean_upstream:
        if code_parity["uat_ahead_of_dev"]["count"] > 0:
            blockers.append(
                f"Upstream UAT has {code_parity['uat_ahead_of_dev']['count']} commit(s) not yet back-synced into Dev. Back-sync UAT -> Dev first."
            )
        if code_parity["main_ahead_of_dev"]["count"] > 0:
            blockers.append(
                f"Upstream Main has {code_parity['main_ahead_of_dev']['count']} commit(s) not yet back-synced into Dev. Back-sync Main -> Dev first."
            )

    live_cloud = None
    if include_live_cloud:
        live_cloud = collect_live_cloud_parity(
            fetcher=live_cloud_fetcher,
            http_prober=live_http_prober,
        )
        lane_refs = {"dev": dev_ref, "uat": uat_ref, "production": main_ref}
        for lane_name, info in live_cloud["lanes"].items():
            branch_ref = lane_refs.get(lane_name)
            api_sha = info["backend_commit_sha"]
            web_sha = info["webapp_commit_sha"]
            serving_sha = api_sha if api_sha == web_sha else ""
            ahead_count: int | None = None
            if (
                branch_ref
                and re.fullmatch(r"[0-9a-f]{40}", serving_sha)
                and _rev_exists(repo_root, serving_sha)
            ):
                ahead_count = _commits_between(repo_root, serving_sha, branch_ref)[
                    "count"
                ]
            info["branch_ahead_of_serving"] = ahead_count
            if require_serving_parity and lane_name in ("dev", "uat"):
                if ahead_count is None:
                    blockers.append(
                        f"Serving parity on {lane_name}: missing, unverified or different backend and webapp deploy SHAs"
                    )
                elif serving_sha != _git(repo_root, ["rev-parse", branch_ref]).strip():
                    blockers.append(
                        f"Serving parity on {lane_name}: branch {branch_ref} differs from live serving {serving_sha[:10]} ({ahead_count} ahead)"
                    )
        blockers.extend(live_cloud["safety_violations"])

    return {
        "status": "blocked" if blockers else "ready",
        "blockers": blockers,
        "code_parity": code_parity,
        "merge_fidelity": merge_fidelity,
        "release_manifest": release_manifest,
        "schema_parity": schema_parity,
        "calendar_trains": trains,
        "version_parity": version_parity,
        "live_cloud": live_cloud,
    }


def format_text_report(report: dict[str, Any]) -> str:
    lines: list[str] = []
    lines.append(f"Release Train Parity Status: {report['status'].upper()}")
    code = report["code_parity"]
    refs = code["refs"]
    lines.append("")
    lines.append("1. Code Parity (Merge-Only Ancestry)")
    lines.append(f"   Refs: dev={refs['dev']}  uat={refs['uat']}  main={refs['main']}")
    lines.append(
        f"   UAT ahead of Dev (must back-sync first): {code['uat_ahead_of_dev']['count']}"
    )
    lines.append(
        f"   Main ahead of Dev (must back-sync first): {code['main_ahead_of_dev']['count']}"
    )
    lines.append(f"   Main ahead of UAT: {code['main_ahead_of_uat']['count']}")
    lines.append(
        f"   Dev ahead of UAT (pending promotion): {code['dev_ahead_of_uat']['count']}"
    )

    for merge in report["merge_fidelity"]["verified_train_graph_comparisons"]:
        lines.append(f"   Verified additions-only graph comparison at {merge[:10]}")

    schema = report["schema_parity"]
    lines.append("")
    lines.append("2. Schema Parity (Database Migrations)")
    lines.append(
        f"   Watermarks: dev={schema['watermarks']['dev']}  uat={schema['watermarks']['uat']}  main={schema['watermarks']['main']}"
    )
    lines.append(
        f"   UAT-only migrations not in Dev: {len(schema['uat_only_not_in_dev'])}"
    )
    lines.append(f"   Dev-only migrations not in UAT: {len(schema['dev_only'])}")
    lines.append(f"   Sequence collisions: {schema['collision_count']}")
    for col in schema["collisions"]:
        lines.append(f"     COLLISION {col['seq']} ({col['kind']}): {col['lanes']}")

    trains = report["calendar_trains"]
    lines.append("")
    lines.append(
        f"3. Uniform Release Trains (YY.M.N · Clock: {trains.get('release_timezone', RELEASE_TIMEZONE)})"
    )
    lines.append(f"   Latest train tag: {trains['latest_train_tag'] or '(none yet)'}")
    lines.append(
        f"   Recommended next train: {trains['recommended_next_train']} "
        f"({trains['recommended_tag']} / {trains.get('recommended_git_tag', 'v' + trains['recommended_next_train'])}, "
        f"Android code {trains.get('recommended_android_version_code', 'n/a')})"
    )
    lines.append(
        "   Deployed tags: "
        + ", ".join(
            f"{k}={v or 'none'}" for k, v in trains["latest_deployed_tags"].items()
        )
    )
    vparity = report.get("version_parity") or {}
    if vparity.get("lanes"):
        lane_bits = []
        for lane_name, vinfo in vparity["lanes"].items():
            if not vinfo.get("canonical_present"):
                lane_bits.append(f"{lane_name}=legacy(no config/release-version.json)")
            else:
                state = (
                    "ok" if vinfo.get("ok") else f"DRIFT({vinfo.get('error_count')})"
                )
                lane_bits.append(
                    f"{lane_name}={vinfo.get('canonical_version')}[{vinfo.get('release_timezone')}:{state}]"
                )
        lines.append("   Uniform version parity: " + ", ".join(lane_bits))

    if report.get("live_cloud"):
        lines.append("")
        lines.append("4. Runtime Capability Flags & Live Cloud Provenance")
        for lane_name, info in report["live_cloud"]["lanes"].items():
            flags = info["flags"]
            drift = info.get("branch_ahead_of_serving")
            drift_label = f"{drift}" if drift is not None else "unknown"
            lines.append(
                f"   [{lane_name}] backend={info['backend_revision'] or 'none'} "
                f"webapp={info['webapp_revision'] or 'none'} "
                f"backend_sha={info['backend_commit_sha'][:10] or 'unknown'} "
                f"webapp_sha={info['webapp_commit_sha'][:10] or 'unknown'} "
                f"branch_ahead={drift_label} "
                f"edge_gateway={'present' if info['sandbox_edge_gateway_present'] else 'absent'} "
                f"sandbox_cutover={flags['HUSSH_AGENT_SANDBOX_CUTOVER_ENABLED']} "
                f"byoc_live={flags['HUSSH_USER_GCP_LIVE']} "
                f"dev_sim={flags['HUSHH_DEV_SIMULATION_ENABLED']}"
            )

            for name in ("backend", "webapp"):
                stage = info.get(f"{name}_stage")
                if stage:
                    lines.append(
                        f"      {name} tag=stage revision={stage['revision']} "
                        f"sha={stage['commit_sha'][:10] or 'unknown'} traffic={stage['percent']}%"
                    )

    manifest = report.get("release_manifest") or {}
    lines.append("")
    lines.append("5. Candidate Release Train Manifest (Feature & Author Trace)")
    if not manifest.get("features"):
        lines.append("   No pending Dev -> UAT feature commits.")
    else:
        lines.append(
            f"   Sampled commits: {manifest['total_sampled']}  Authors: {', '.join(manifest['authors'])}"
        )
        for domain, entries in manifest["features"].items():
            domain_authors = sorted({e["author"] for e in entries})
            lines.append(
                f"   [{domain}] {len(entries)} commit(s) by {', '.join(domain_authors)}"
            )
            for entry in entries[:3]:
                lines.append(
                    f"     * {entry['sha']} ({entry['author']}): {entry['subject']}"
                )

    if report["blockers"]:
        lines.append("")
        lines.append("Blockers:")
        for blocker in report["blockers"]:
            lines.append(f"   - {blocker}")
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Compute the 5-dimension Release Train & Environment Parity Matrix."
    )
    parser.add_argument("--repo-root", default=None, help="Git repository root.")
    parser.add_argument("--dev-ref", default="origin/dev", help="Dev git ref.")
    parser.add_argument("--uat-ref", default="origin/uat", help="UAT git ref.")
    parser.add_argument("--main-ref", default="origin/main", help="Main git ref.")
    parser.add_argument(
        "--live-cloud",
        action="store_true",
        help="Also query Cloud Run service posture across Dev, UAT, and Production.",
    )
    parser.add_argument(
        "--require-clean-upstream",
        action="store_true",
        help="Exit non-zero if UAT or Main has commits not yet back-synced into Dev, or on any migration collision.",
    )
    parser.add_argument(
        "--require-serving-parity",
        action="store_true",
        help="Require both serving web and backend SHAs to match each Dev and UAT branch head exactly.",
    )
    group = parser.add_mutually_exclusive_group()
    group.add_argument(
        "--json", action="store_true", dest="as_json", help="Emit JSON output."
    )
    group.add_argument(
        "--text", action="store_true", dest="as_text", help="Emit human text output."
    )
    args = parser.parse_args(argv)
    if args.require_serving_parity and not args.live_cloud:
        parser.error("--require-serving-parity requires --live-cloud")

    repo_root = (
        Path(args.repo_root).resolve()
        if args.repo_root
        else Path(__file__).resolve().parents[2]
    )
    report = build_parity_report(
        repo_root,
        dev_ref=args.dev_ref,
        uat_ref=args.uat_ref,
        main_ref=args.main_ref,
        include_live_cloud=args.live_cloud,
        require_clean_upstream=args.require_clean_upstream,
        require_serving_parity=args.require_serving_parity,
    )
    if args.as_json:
        sys.stdout.write(json.dumps(report, indent=2) + "\n")
    else:
        sys.stdout.write(format_text_report(report))
    return 1 if report["status"] == "blocked" else 0


if __name__ == "__main__":
    raise SystemExit(main())
