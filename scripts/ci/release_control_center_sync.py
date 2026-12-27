#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Keep the pinned Release Control Center issue in step with live state.

Two commands, both read-only against Cloud Run and every database:

``collect``
    Reads one lane's serving Cloud Run revisions (and the production ``stage``
    tag) with ``gcloud run services|revisions describe``, the text model and
    payment modes on the serving and staged API revisions, and the private agent image and
    standby count from the sandbox cluster. Writes a small JSON fact file. It
    never deploys, never changes traffic and never reads a database.

``publish``
    Merges the lane fact files and git facts (branch heads, the canonical
    version and the highest release migration at each serving commit) into the
    snapshot already embedded in the issue, renders it with the existing
    ``render_control_center_markdown`` renderer, and rewrites the issue body
    only when the rendered state differs. Operator prose (the notice block,
    store notes, plans and rehearsal text) is carried over unchanged.

Unreadable live facts retain previous values. Dark runtime settings and traffic
require current evidence, so a missing observation cannot imply cold readiness.
"""

from __future__ import annotations

import argparse
import base64
import copy
import datetime as dt
import json
import os
import re
import ssl
import subprocess
import sys
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Mapping

_HERE = Path(__file__).resolve().parent
_REPO_ROOT = _HERE.parents[1]
for _path in (str(_HERE), str(_REPO_ROOT / "scripts" / "ops")):
    if _path not in sys.path:
        sys.path.insert(0, _path)

import release_train_parity as rtp  # noqa: E402
import release_version_control as rvc  # noqa: E402

LANE_SCHEMA = "hussh-release-control-lane-v1"
SHA40_RE = re.compile(r"^[0-9a-f]{40}$")
SHORT_SHA_LEN = 10
DEFAULT_ISSUE = 10174
DEFAULT_REPO = "hushh-labs/hushh-research"
RING_HEADING = "## 1. Live Environment Ring Matrix"
PLANS_HEADING = "## 3. Active Milestone Initiatives (Project 79)"

# Lane name -> Cloud Run project, region and the protected branch it serves.
LANES: dict[str, dict[str, str]] = {
    "dev": {
        "project": "hushh-pda-dev",
        "region": "us-central1",
        "branch": "dev",
        "cluster": "hussh-one-sandbox-dev",
    },
    "uat": {
        "project": "hushh-pda-uat",
        "region": "us-central1",
        "branch": "uat",
        "cluster": "hussh-one-sandbox-uat",
    },
    "production": {
        "project": "hushh-pda",
        "region": "us-central1",
        "branch": "main",
        "cluster": "hussh-one-sandbox-prod",
    },
}
SERVICES: dict[str, str] = {"backend": "consent-protocol", "web": "hushh-webapp"}

# Snapshot ring ``environment`` -> (lane, traffic slot). ``stage`` reads the
# zero-traffic ``stage`` tag on the production services.
RING_SOURCES: dict[str, tuple[str, str]] = {
    "production": ("production", "live"),
    "stage_dark": ("production", "stage"),
    "uat": ("uat", "live"),
    "dev": ("dev", "live"),
}

# Statuses the renderer can derive from facts. Any other status (for example
# BLOCKED_SHARED_EDGE) is an operator judgment and survives only while the
# serving revisions it described are unchanged.
DERIVED_STATUSES = frozenset(
    {
        "IN_SYNC",
        "DEPLOY_PENDING",
        "HELD_ON_BASELINE",
        "HOTFIX_DIVERGED",
        "SPLIT_SERVICE",
        "DARK_STAGE_COLD_READY",
        "DARK_STAGE_WARM",
        "DARK_STAGE_UNVERIFIED",
    }
)
# The configured tag selects a pool, not a verified gateway revision. The
# public image ID is shortened and can also be a commit tag. Neither proves
# these legacy snapshot fields, even if a previous sync advanced the API.
UNVERIFIED_DARK_FIELDS = ("edge_revision", "edge_tag", "pod_digest")
SYNCED_RING_FIELDS = (
    "web_revision",
    "backend_revision",
    "web_sha",
    "backend_sha",
    "branch_sha",
    "version",
    "db_schema",
    "public_traffic_percent",
    "status",
    "warm_pods",
    "pod_image",
    "text_model",
    "payment_modes",
)

# The issue is public. Only these plain settings leave the service description,
# and only when the value has the expected shape. Secrets have no ``value``.
TEXT_MODEL_ENV = "HUSSH_GEMINI_TEXT_MODEL"
TEXT_MODEL_RE = re.compile(r"^gemini-[a-z0-9][a-z0-9.-]{0,60}$")
PAYMENT_MODE_ENVS = ("STRIPE_MODE", "STRIPE_CONNECT_MODE", "PKM_ANSWER_STRIPE_MODE")
PAYMENT_MODES = frozenset({"test", "live"})

SANDBOX_NAMESPACE = "hussh-agents"
SANDBOX_POOL = "hussh-one-warm-pool"
SANDBOX_API = "apis/extensions.agents.x-k8s.io/v1beta1/namespaces"
IMAGE_DIGEST_RE = re.compile(r"@(sha256:[0-9a-f]{64})$")
IMAGE_TAG_RE = re.compile(r":([0-9a-f]{40})$")

# Same tag grammar and route as scripts/deploy/dark_sandbox_route.py.
DARK_EDGE_URL = re.compile(
    r"https://(dark-([1-9][0-9]{0,14})-[1-9][0-9]{0,3})"
    r"---sandbox-edge-gateway-[a-z0-9-]+\.a\.run\.app"
)
READ_ERRORS = (
    OSError,
    subprocess.SubprocessError,
    ValueError,
    LookupError,
    TypeError,
    AttributeError,
)

PLAY_TRACKS = frozenset({"internal", "internalsharing", "production"})

Describe = Callable[[str, str, str], "dict[str, Any] | None"]
ReadSandbox = Callable[[str, str, str], "Callable[[str], dict[str, Any]]"]


def utc_now() -> str:
    return (
        dt.datetime.now(dt.timezone.utc)
        .replace(microsecond=0)
        .strftime("%Y-%m-%dT%H:%M:%SZ")
    )


# --------------------------------------------------------------------------- collect


def _default_describe(project: str, region: str, service: str) -> dict[str, Any] | None:
    env = dict(os.environ)
    env["CLOUDSDK_CORE_DISABLE_PROMPTS"] = "1"
    return rtp._describe_cloud_run_service(
        project=project, region=region, service=service, env=env
    )


def _default_revision(project: str, region: str, name: str) -> dict[str, Any] | None:
    return rtp._describe_cloud_run_resource(
        project=project,
        region=region,
        kind="revisions",
        name=name,
        env={**os.environ, "CLOUDSDK_CORE_DISABLE_PROMPTS": "1"},
    )


def _default_read_sandbox(
    project: str, region: str, cluster: str
) -> Callable[[str], dict[str, Any]]:
    """Return a GET-only reader for one cluster, pinned to its own certificate."""

    def gcloud(*args: str) -> str:
        env = {**os.environ, "CLOUDSDK_CORE_DISABLE_PROMPTS": "1"}
        return subprocess.run(  # noqa: S603 - fixed gcloud executable, read-only subcommands
            [rtp._resolve_gcloud_bin(env), *args],
            text=True,
            capture_output=True,
            check=True,
            timeout=60,
            env=env,
        ).stdout

    doc = json.loads(
        gcloud(
            "container", "clusters", "describe", cluster,
            "--project", project, "--region", region, "--format=json",
        )
    )  # fmt: skip
    context = ssl.create_default_context(
        cadata=base64.b64decode(doc["masterAuth"]["clusterCaCertificate"]).decode()
    )
    token = gcloud("auth", "print-access-token").strip()

    def get(path: str) -> dict[str, Any]:
        request = urllib.request.Request(  # noqa: S310 - https only, cluster address from gcloud
            f"https://{doc['endpoint']}/{path}",
            headers={"Authorization": f"Bearer {token}"},
        )
        with urllib.request.urlopen(  # noqa: S310  # nosec B310
            request, context=context, timeout=20
        ) as response:
            return json.load(response)

    return get


def _image_id(reference: str) -> str:
    """Shorten an image reference to its digest or commit tag, never its registry."""
    if match := IMAGE_DIGEST_RE.search(reference):
        return match.group(1)[: len("sha256:") + 12]
    if match := IMAGE_TAG_RE.search(reference):
        return match.group(1)[:SHORT_SHA_LEN]
    raise ValueError("agent image is not pinned to a digest or commit")


def read_private_agents(
    get: Callable[[str], dict[str, Any]], *, dark_tag: str | None = None
) -> dict[str, Any]:
    """Read the standby count and the image new private agents start from."""
    base = f"{SANDBOX_API}/{SANDBOX_NAMESPACE}"
    pool_name = f"one-{dark_tag}" if dark_tag else SANDBOX_POOL

    def resource(kind: str, name: str) -> dict[str, Any]:
        doc = get(f"{base}/{kind}/{name}")
        if dark_tag:
            metadata = doc["metadata"]
            if (
                metadata["name"] != name
                or metadata["namespace"] != SANDBOX_NAMESPACE
                or metadata.get("deletionTimestamp")
            ):
                raise ValueError("dark sandbox identity mismatch")
        return doc["spec"]

    pool = resource("sandboxwarmpools", pool_name)
    # An omitted count is unknown, not zero.
    replicas = pool["replicas"]
    if type(replicas) is not int or replicas < 0:
        raise ValueError("invalid standby count")
    template_name = pool["sandboxTemplateRef"]["name"]
    if dark_tag and template_name != f"pod-{dark_tag}":
        raise ValueError("dark pool points to a different template")
    template = resource("sandboxtemplates", template_name)
    containers = template["podTemplate"]["spec"]["containers"]
    images = {item["image"] for item in containers}
    if len(images) != 1:
        raise ValueError("agent containers use different images")
    return {"warm_pods": replicas, "image": _image_id(images.pop())}


def _public_settings(revision: Mapping[str, Any]) -> dict[str, Any]:
    """Return the allowlisted model and payment modes of one frozen revision."""
    containers = (revision.get("spec") or {}).get("containers") or [{}]
    values = {
        str(item.get("name")): str(item["value"])
        for item in containers[0].get("env") or []
        if "value" in item
    }
    model = values.get(TEXT_MODEL_ENV, "")
    modes = {}
    for name in PAYMENT_MODE_ENVS:
        mode = values.get(name, "").strip().lower()
        modes[name] = mode if mode in PAYMENT_MODES else ("other" if mode else "unset")
    return {
        "text_model": model if TEXT_MODEL_RE.fullmatch(model) else None,
        "payment_modes": modes,
    }


def _collect_stage_backend(
    stage: dict[str, Any], cfg: Mapping[str, str], describe_revision: Describe
) -> str:
    """Bind settings and pool selection to the same immutable backend revision."""
    name = stage["revision"]
    revision = describe_revision(cfg["project"], cfg["region"], name)
    if (
        not revision
        or revision["metadata"]["name"] != name
        or not SHA40_RE.fullmatch(stage["sha"])
        or rtp._deploy_sha(revision) != stage["sha"]
    ):
        raise ValueError("stage backend identity mismatch")
    env = revision["spec"]["containers"][0]["env"]
    if not isinstance(env, list):
        raise ValueError("invalid stage environment")
    stage["settings"] = _public_settings(revision)
    urls = [
        item.get("value")
        for item in env
        if item.get("name") == "HUSSH_SANDBOX_EDGE_PUBLIC_URL"
    ]
    match = DARK_EDGE_URL.fullmatch(urls[0]) if len(urls) == 1 else None
    run_id = revision["metadata"]["labels"].get("github-run-id")
    if not match or (run_id and run_id != match[2]):
        raise ValueError("unverified dark edge route")
    return match[1]


def collect_lane(
    lane: str,
    *,
    describe: Describe | None = None,
    describe_revision: Describe | None = None,
    read_sandbox: ReadSandbox | None = None,
    now: str | None = None,
) -> dict[str, Any]:
    """Read the serving revision and deploy SHA of each service in one lane."""
    cfg = LANES[lane]
    reader = describe or _default_describe
    services: dict[str, Any] = {}
    errors: list[str] = []
    for key, name in SERVICES.items():
        try:
            doc = reader(cfg["project"], cfg["region"], name)
        except ValueError as exc:
            errors.append(f"{name}: {exc}")
            continue
        if not doc:
            errors.append(f"{name}: describe unavailable")
            continue
        status = doc.get("status") or {}
        live_template = (doc.get("spec") or {}).get("template") or {}
        entry: dict[str, Any] = {
            "revision": str(status.get("servingRevisionName") or ""),
            "sha": rtp._deploy_sha(live_template),
            "stage": None,
        }
        stage = status.get("stage")
        if isinstance(stage, Mapping) and stage.get("revision"):
            entry["stage"] = {
                "revision": str(stage.get("revision") or ""),
                "sha": str(stage.get("commit_sha") or ""),
                "percent": stage.get("percent"),
            }
        if key == "backend":
            entry["settings"] = _public_settings(live_template)
        services[key] = entry
    dark_tag = None
    backend = services.get("backend") or {}
    stage = backend.get("stage")
    if (
        lane == "production"
        and stage
        and type(stage["percent"]) is int
        and stage["percent"] == 0
    ):
        try:
            if stage["revision"] == backend["revision"]:
                raise ValueError("stage is serving live traffic")
            dark_tag = _collect_stage_backend(
                stage, cfg, describe_revision or _default_revision
            )
        except READ_ERRORS as exc:
            errors.append(f"stage backend or route: unavailable ({type(exc).__name__})")

    private_agents = None
    get = None
    try:
        get = (read_sandbox or _default_read_sandbox)(
            cfg["project"], cfg["region"], cfg["cluster"]
        )
        private_agents = read_private_agents(get)
    except READ_ERRORS as exc:
        # Type only. A cluster error can carry an address or a response body.
        errors.append(f"private agents: unavailable ({type(exc).__name__})")
    if dark_tag and get and stage:
        try:
            stage["private_agents"] = read_private_agents(get, dark_tag=dark_tag)
        except READ_ERRORS as exc:
            errors.append(f"stage private agents: unavailable ({type(exc).__name__})")
    return {
        "schema": LANE_SCHEMA,
        "lane": lane,
        "collected_at": now or utc_now(),
        "services": services,
        "private_agents": private_agents,
        "errors": errors,
    }


# --------------------------------------------------------------------------- git facts


@dataclass
class GitFacts:
    """Read-only git lookups against a local clone (blobless is enough)."""

    repo_root: Path

    def _git(self, *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(  # noqa: S603 - fixed git executable, read-only subcommands
            ["git", "-C", str(self.repo_root), *args],
            text=True,
            capture_output=True,
            check=False,
        )

    def branch_head(self, branch: str) -> str | None:
        for ref in (f"refs/remotes/origin/{branch}", f"refs/heads/{branch}"):
            proc = self._git("rev-parse", "--verify", "-q", f"{ref}^{{commit}}")
            if proc.returncode == 0 and SHA40_RE.fullmatch(proc.stdout.strip()):
                return proc.stdout.strip()
        return None

    def has_commit(self, sha: str) -> bool:
        return (
            bool(SHA40_RE.fullmatch(sha))
            and self._git("cat-file", "-e", f"{sha}^{{commit}}").returncode == 0
        )

    def version_at(self, sha: str) -> str | None:
        if not self.has_commit(sha):
            return None
        proc = self._git("show", f"{sha}:{rvc.CANONICAL_VERSION_REL}")
        if proc.returncode != 0:
            return None
        try:
            return str(
                rvc.load_canonical_release_config(self.repo_root, raw_text=proc.stdout)[
                    "version"
                ]
            )
        except (rvc.UnsafeReleaseBundle, KeyError):
            return None

    def schema_at(self, sha: str) -> int | None:
        if not self.has_commit(sha):
            return None
        migrations = rtp._list_migrations(self.repo_root, sha)
        return max((item["seq"] for item in migrations.values()), default=None)


# --------------------------------------------------------------------------- publish


def extract_operator_notice(body: str) -> str:
    """Return the operator-written block between the header line and the ring table."""
    lines = body.splitlines()
    try:
        start = (
            next(
                i
                for i, line in enumerate(lines)
                if line.startswith("**Last Updated:**")
            )
            + 1
        )
        end = next(i for i, line in enumerate(lines) if line.strip() == RING_HEADING)
    except StopIteration:
        return ""
    if end <= start:
        return ""
    return "\n".join(lines[start:end]).strip()


def keep_operator_plans(rendered: str, current: str) -> str:
    """Keep the hand-written plans section. This sync only owns measured facts."""

    def section(body: str) -> tuple[int, int] | None:
        start = body.find(f"{PLANS_HEADING}\n")
        end = body.find("\n## ", start + 1) if start >= 0 else -1
        return (start, end) if end > start else None

    old, new = section(current), section(rendered)
    if old is None or new is None:
        return rendered
    return rendered[: new[0]] + current[old[0] : old[1]] + rendered[new[1] :]


def version_branch(snapshot: Mapping[str, Any]) -> str:
    """The branch the board links its version to. Main when the link names none."""
    match = re.search(
        r"/blob/(main|uat|dev)/config/release-version\.json$",
        str(snapshot.get("canonical_version_url") or ""),
    )
    return match.group(1) if match else "main"


def _short(sha: str) -> str:
    return sha[:SHORT_SHA_LEN]


def _ring_facts(
    services: Mapping[str, Any], slot: str
) -> dict[str, Any]:
    """A backend-only dark deployment can have no matching frontend tag."""
    facts: dict[str, Any] = {}
    for key in ("web", "backend"):
        entry = services.get(key) or {}
        target = entry.get("stage") if slot == "stage" else entry
        if (
            not target
            or not target.get("revision")
            or (slot == "stage" and target["revision"] == entry.get("revision"))
            or not SHA40_RE.fullmatch(str(target.get("sha") or ""))
        ):
            continue
        facts[key] = target
    return facts


def _merge_runtime_facts(
    ring: dict[str, Any],
    backend: Mapping[str, Any],
    agents: Mapping[str, Any] | None,
    notes: list[str],
) -> None:
    """Apply the selected slot's agent and allowlisted backend facts."""
    if agents:
        ring["warm_pods"] = agents["warm_pods"]
        ring["pod_image"] = agents["image"]
    else:
        notes.append(f"{ring.get('name')}: private agent state unavailable")
    settings = backend.get("settings") or {}
    if settings.get("text_model"):
        ring["text_model"] = settings["text_model"]
    if settings.get("payment_modes"):
        ring["payment_modes"] = dict(settings["payment_modes"])


def _record_play_upload(
    snapshot: dict[str, Any], play: Mapping[str, str], recorded: str
) -> None:
    """Record an upload on its own track row. The public store row stays operator-owned."""
    channel = f"Android Google Play ({play['track']})"
    stores = snapshot.setdefault("mobile_stores", [])
    row = next((item for item in stores if item.get("channel") == channel), None)
    if row is None:
        row = {"channel": channel}
        stores.append(row)
    row.update(
        version=str(play["version"]),
        build_code=str(play["version_code"]),
        status="UPLOADED",
        notes=f"Recorded on {recorded} UTC from the Google Play upload run.",
    )


def merge_live_state(
    snapshot: Mapping[str, Any],
    lanes: Mapping[str, Mapping[str, Any]],
    git: GitFacts,
    *,
    testflight: Mapping[str, str] | None = None,
    play: Mapping[str, str] | None = None,
    recorded: str = "",
) -> tuple[dict[str, Any], list[str]]:
    """Merge current observations, clearing unverified dark runtime facts."""
    new = copy.deepcopy(dict(snapshot))
    notes: list[str] = []
    rings: list[dict[str, Any]] = new.get("rings") or []
    for ring in rings:
        ring_env = str(ring.get("environment") or "")
        source = RING_SOURCES.get(ring_env)
        if not source:
            continue
        lane, slot = source
        state = lanes.get(lane) or {}
        services = state.get("services") or {}
        facts = _ring_facts(services, slot)
        if slot == "stage":
            # Never reuse the previous train's settings or infer zero from absence.
            for field in (
                *UNVERIFIED_DARK_FIELDS,
                "warm_pods",
                "pod_image",
                "text_model",
                "payment_modes",
                "public_traffic_percent",
            ):
                ring.pop(field, None)
            backend = facts.get("backend") or {}
            percent = backend.get("percent")
            if type(percent) is int and 0 <= percent <= 100:
                web_percent = (facts.get("web") or {}).get("percent")
                if type(web_percent) is int and web_percent == percent:
                    ring["public_traffic_percent"] = percent
                if percent == 0:
                    _merge_runtime_facts(
                        ring, backend, backend.get("private_agents"), notes
                    )
            if "public_traffic_percent" not in ring:
                notes.append(f"{ring.get('name')}: stage traffic unverified")
        elif lane in lanes:
            _merge_runtime_facts(
                ring, services.get("backend") or {}, state.get("private_agents"), notes
            )
        if len(facts) != 2:
            notes.append(
                f"{ring.get('name', ring_env)}: Cloud Run state unavailable, kept previous revisions for missing services"
            )
            if slot != "stage":
                continue
        before = {
            field: ring.get(field) for field in ("web_revision", "backend_revision")
        }
        for service, target in facts.items():
            ring[f"{service}_revision"] = target["revision"]
            ring[f"{service}_sha"] = _short(target["sha"])
        if facts:
            head = git.branch_head(LANES[lane]["branch"])
            if head:
                ring["branch_sha"] = _short(head)
        if "web" in facts:
            web_sha = facts["web"]["sha"]
            version = git.version_at(web_sha)
            if version:
                ring["version"] = f"{version} ({_short(web_sha)})"
        if "backend" in facts:
            schema = git.schema_at(facts["backend"]["sha"])
            if schema is not None:
                ring["db_schema"] = schema
        revisions_changed = before != {field: ring.get(field) for field in before}
        prior_status = str(ring.get("status") or "")
        if revisions_changed or not prior_status or prior_status in DERIVED_STATUSES:
            ring["status"] = rvc.classify_ring_status({**ring, "status": None})

    version_head = git.branch_head(version_branch(new))
    if version_head:
        canonical = git.version_at(version_head)
        if canonical:
            new["canonical_version"] = canonical

    if testflight and testflight.get("version") and testflight.get("build"):
        for store in new.get("mobile_stores") or []:
            if store.get("channel") == "iOS TestFlight":
                store["version"] = str(testflight["version"])
                store["build_code"] = str(testflight["build"])
                store["status"] = "UPLOADED"
                store["notes"] = (
                    f"Recorded on {recorded} UTC from the TestFlight upload run."
                )
                break
    if play:
        _record_play_upload(new, play, recorded)
    return new, notes


def _canonical(snapshot: Mapping[str, Any]) -> str:
    """Render with volatile metadata pinned so only real state differences count."""
    pinned = {**snapshot, "updated_at": "pinned", "live_sync": None}
    return rvc.render_control_center_markdown(pinned)


def ring_changes(old: Mapping[str, Any], new: Mapping[str, Any]) -> list[str]:
    changes: list[str] = []
    old_rings = {str(r.get("environment")): r for r in old.get("rings") or []}
    for ring in new.get("rings") or []:
        prior = old_rings.get(str(ring.get("environment"))) or {}
        if ring.get("environment") == "stage_dark":
            for field in UNVERIFIED_DARK_FIELDS:
                if field in prior and field not in ring:
                    changes.append(f"{ring.get('name')}: cleared unverified {field}")
        for field in SYNCED_RING_FIELDS:
            if prior.get(field) != ring.get(field):
                changes.append(
                    f"{ring.get('name')}: {field} {prior.get(field)!r} -> {ring.get(field)!r}"
                )
    if old.get("canonical_version") != new.get("canonical_version"):
        changes.append(
            f"canonical_version {old.get('canonical_version')!r} -> {new.get('canonical_version')!r}"
        )
    if old.get("mobile_stores") != new.get("mobile_stores"):
        prior_stores = {
            str(s.get("channel")): s for s in old.get("mobile_stores") or []
        }
        for store in new.get("mobile_stores") or []:
            channel = str(store.get("channel"))
            if prior_stores.get(channel) != store:
                changes.append(f"mobile_stores: {channel} row updated")
    return changes


@dataclass(frozen=True)
class PublishPlan:
    body: str | None
    changes: list[str]
    notes: list[str]


def plan_publish(
    current_body: str,
    lanes: Mapping[str, Mapping[str, Any]],
    git: GitFacts,
    *,
    now: str,
    run_url: str = "",
    testflight: Mapping[str, str] | None = None,
    play: Mapping[str, str] | None = None,
) -> PublishPlan:
    """Decide the new issue body. ``body`` is None when nothing should be written."""
    snapshot = rvc.extract_snapshot_from_markdown(current_body)
    if not isinstance(snapshot, dict) or not isinstance(snapshot.get("rings"), list):
        return PublishPlan(
            None,
            [],
            ["No embedded snapshot found in the issue body; refusing to write."],
        )
    notice = extract_operator_notice(current_body)
    if notice:
        snapshot = {**snapshot, "operator_notice": notice}
    merged, notes = merge_live_state(
        snapshot, lanes, git, testflight=testflight, play=play, recorded=now[:10]
    )
    if _canonical(merged) == _canonical(snapshot):
        return PublishPlan(None, [], notes)
    merged["updated_at"] = now
    merged["live_sync"] = {
        "source": "release-control-center-sync",
        "run_url": run_url,
        "lanes_read": sorted(
            lane for lane, state in lanes.items() if state.get("services")
        ),
        "db_schema_basis": "highest release migration in the serving backend commit",
    }
    return PublishPlan(
        keep_operator_plans(rvc.render_control_center_markdown(merged), current_body),
        ring_changes(snapshot, merged),
        notes,
    )


def play_upload(track: str, version: str, version_code: str) -> dict[str, str] | None:
    """Validate the Play inputs. Blank means no upload, anything malformed is refused."""
    track, version, version_code = (v.strip() for v in (track, version, version_code))
    if not (track and version and version_code):
        return None
    if track not in PLAY_TRACKS or not re.fullmatch(r"[1-9][0-9]{0,9}", version_code):
        raise ValueError("Invalid Google Play track or version code")
    rvc.parse_yymn(version)
    return {"track": track, "version": version, "version_code": version_code}


def load_lane_states(lane_dir: Path) -> dict[str, dict[str, Any]]:
    states: dict[str, dict[str, Any]] = {}
    if not lane_dir.is_dir():
        return states
    for path in sorted(lane_dir.rglob("*.json")):
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if (
            isinstance(payload, dict)
            and payload.get("schema") == LANE_SCHEMA
            and payload.get("lane") in LANES
        ):
            states[str(payload["lane"])] = payload
    return states


# --------------------------------------------------------------------------- GitHub I/O


def _gh(*args: str, stdin: str | None = None) -> str:
    proc = subprocess.run(  # noqa: S603 - fixed gh executable, repo-owned arguments
        ["gh", *args],
        input=stdin,
        text=True,
        capture_output=True,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(
            f"gh {args[0]} {args[1] if len(args) > 1 else ''} failed (exit {proc.returncode})"
        )
    return proc.stdout


def read_issue_body(repo: str, issue: int) -> str:
    return _gh(
        "issue", "view", str(issue), "--repo", repo, "--json", "body", "--jq", ".body"
    )


def write_issue_body(repo: str, issue: int, body: str) -> None:
    _gh("issue", "edit", str(issue), "--repo", repo, "--body-file", "-", stdin=body)


def _summary(lines: list[str]) -> None:
    for line in lines:
        print(line)
    target = os.environ.get("GITHUB_STEP_SUMMARY")
    if target:
        with Path(target).open("a", encoding="utf-8") as handle:
            handle.write("\n".join(lines) + "\n")


def _section_headers(body: str) -> list[str]:
    return [line for line in body.splitlines() if line.startswith("#")]


# --------------------------------------------------------------------------- CLI


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)

    p_collect = sub.add_parser(
        "collect", help="Read one lane's serving Cloud Run state (read-only)"
    )
    p_collect.add_argument("--lane", required=True, choices=sorted(LANES))
    p_collect.add_argument("--output", required=True, type=Path)

    p_publish = sub.add_parser(
        "publish", help="Rewrite the Control Center issue when live state drifted"
    )
    p_publish.add_argument("--lane-dir", required=True, type=Path)
    p_publish.add_argument("--repo", default=DEFAULT_REPO)
    p_publish.add_argument("--issue", type=int, default=DEFAULT_ISSUE)
    p_publish.add_argument(
        "--body-file",
        type=Path,
        help="Read the current body from a file instead of GitHub",
    )
    p_publish.add_argument("--testflight-version", default="")
    p_publish.add_argument("--testflight-build", default="")
    p_publish.add_argument("--play-track", default="")
    p_publish.add_argument("--play-version", default="")
    p_publish.add_argument("--play-version-code", default="")
    p_publish.add_argument("--run-url", default="")
    p_publish.add_argument(
        "--dry-run",
        action="store_true",
        help="Never write; print lengths and headers only",
    )

    args = parser.parse_args(argv)

    if args.command == "collect":
        state = collect_lane(args.lane)
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(
            json.dumps(state, indent=2, sort_keys=True) + "\n", encoding="utf-8"
        )
        services = state["services"]
        _summary(
            [f"- Lane `{args.lane}`: read {len(services)}/{len(SERVICES)} services"]
            + [f"  - {err}" for err in state["errors"]]
        )
        return 0

    current = (
        args.body_file.read_text(encoding="utf-8")
        if args.body_file
        else read_issue_body(args.repo, args.issue)
    )
    testflight = (
        {
            "version": args.testflight_version.strip(),
            "build": args.testflight_build.strip(),
        }
        if args.testflight_version.strip() and args.testflight_build.strip()
        else None
    )
    play: dict[str, str] | None = None
    play_notes: list[str] = []
    try:
        play = play_upload(args.play_track, args.play_version, args.play_version_code)
    except (ValueError, rvc.UnsafeReleaseBundle):
        # A bad store input must not stop the ring facts from being refreshed.
        play_notes.append(
            "- Note: Google Play upload facts are malformed; row unchanged."
        )
    plan = plan_publish(
        current,
        load_lane_states(args.lane_dir),
        GitFacts(_REPO_ROOT),
        now=utc_now(),
        run_url=args.run_url,
        testflight=testflight,
        play=play,
    )
    lines = ["### Release Control Center sync"]
    lines += play_notes + [f"- Note: {note}" for note in plan.notes]
    if plan.body is None:
        lines.append(
            f"- In sync: issue #{args.issue} already matches live state; nothing written."
        )
        _summary(lines)
        return 0
    lines.append(
        f"- Drift: {len(plan.changes)} field(s) differ from issue #{args.issue}."
    )
    lines += [f"  - {change}" for change in plan.changes]
    if args.dry_run:
        lines.append(f"- Dry run: rendered {len(plan.body)} characters; not written.")
        lines += [f"  - `{header}`" for header in _section_headers(plan.body)]
        _summary(lines)
        return 0
    write_issue_body(args.repo, args.issue, plan.body)
    lines.append(f"- Updated issue #{args.issue}.")
    _summary(lines)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
