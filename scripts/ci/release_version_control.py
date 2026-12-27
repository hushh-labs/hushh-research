# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Uniform YY.M.N release version resolver, immutable bundle manifest, and ring control engine."""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import re
import subprocess
import sys
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

STRICT_YYMN_RE = re.compile(r"^(?P<yy>[1-9][0-9])\.(?P<month>[1-9]|1[0-2])\.(?P<seq>[1-9][0-9]{0,3})$")
LEGACY_TRAIN_TAG_RE = re.compile(
    r"^(?:refs/tags/)?train/20(?P<yy>[2-9][0-9])\.(?P<month>0?[1-9]|1[0-2])\.(?P<seq>[1-9][0-9]{0,3})$"
)
UNIFIED_TAG_RE = re.compile(
    r"^(?:refs/tags/)?(?:v|train/)(?P<yy>[1-9][0-9])\.(?P<month>[1-9]|1[0-2])\.(?P<seq>[1-9][0-9]{0,3})$"
)
SHA40_RE = re.compile(r"^[0-9a-f]{40}$")
DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
SNAPSHOT_MARKER_PREFIX = "<!-- hussh-release-control-snapshot:v1\n"
SNAPSHOT_MARKER_SUFFIX = "\n-->"
MAX_PLAY_VERSION_CODE = 2_100_000_000
NOV_2026_CUTOVER_FLOOR = 50
CANONICAL_RELEASE_TIMEZONE = "UTC"

CANONICAL_VERSION_REL = "config/release-version.json"
WEB_PACKAGE_JSON_REL = "hushh-webapp/package.json"
WEB_PACKAGE_LOCK_REL = "hushh-webapp/package-lock.json"
# The in-repo @hushh/morphy design-system package ships on the same release version.
# Optional so refs that predate the package still verify.
MORPHY_PACKAGE_JSON_REL = "hushh-webapp/packages/morphy/package.json"
BACKEND_PYPROJECT_REL = "consent-protocol/pyproject.toml"
BACKEND_UV_LOCK_REL = "consent-protocol/uv.lock"
POD_RELEASE_JSON_REL = "deploy/pod-release.json"
IOS_PBXPROJ_REL = "hushh-webapp/ios/App/App.xcodeproj/project.pbxproj"
ANDROID_BUILD_GRADLE_REL = "hushh-webapp/android/app/build.gradle"
IOS_SHIPPING_BUNDLE_IDS = frozenset({"com.hushh.app", "com.hushh.app.ChatNotificationService"})
PBX_BUILD_SETTINGS_RE = re.compile(r"(buildSettings\s*=\s*\{)([^}]*)(\};)", re.DOTALL)
PBX_BUNDLE_ID_RE = re.compile(r"PRODUCT_BUNDLE_IDENTIFIER\s*=\s*([^;\s]+)\s*;")
PBX_MARKETING_RE = re.compile(r"(MARKETING_VERSION\s*=\s*)([^;\s]+)(\s*;)")
GRADLE_VERSION_CODE_RE = re.compile(r"(versionCode\s+)([0-9]+)")
GRADLE_VERSION_NAME_RE = re.compile(r'(versionName\s+")([^"]+)(")')
PYPROJECT_VERSION_RE = re.compile(
    r'(\[project\][\s\S]*?^version\s*=\s*")([^"]+)(")',
    re.MULTILINE,
)
UV_LOCK_PKG_VERSION_RE = re.compile(
    r'(\[\[package\]\]\s*\nname\s*=\s*"hushh-consent-protocol"\s*\nversion\s*=\s*")([^"]+)(")',
    re.MULTILINE,
)


class UnsafeReleaseBundle(ValueError):
    """Raised when a release version, mobile build code, or multi-step switch contract fails validation."""


@dataclass(frozen=True, order=True)
class ReleaseVersion:
    yy: int
    month: int
    seq: int

    def __str__(self) -> str:
        return f"{self.yy}.{self.month}.{self.seq}"

    @property
    def git_tag(self) -> str:
        return f"v{self}"

    @property
    def train_tag(self) -> str:
        return f"train/{self}"


def require(condition: Any, message: str) -> None:
    if not condition:
        raise UnsafeReleaseBundle(message)


def parse_yymn(value: str) -> ReleaseVersion:
    cleaned = str(value or "").strip()
    match = STRICT_YYMN_RE.fullmatch(cleaned)
    require(
        match is not None,
        f"Invalid YY.M.N version '{cleaned}'; expected strict SemVer without leading zeros (for example 26.11.50).",
    )
    assert match is not None
    return ReleaseVersion(int(match.group("yy")), int(match.group("month")), int(match.group("seq")))


def parse_release_tag(tag: str) -> ReleaseVersion | None:
    cleaned = str(tag or "").strip()
    for pattern in (UNIFIED_TAG_RE, LEGACY_TRAIN_TAG_RE):
        match = pattern.fullmatch(cleaned)
        if match:
            return ReleaseVersion(
                int(match.group("yy")),
                int(match.group("month")),
                int(match.group("seq")),
            )
    return None


def next_yymn_version(
    existing_tags: list[str],
    today: dt.date | None = None,
    *,
    nov_2026_floor: int = NOV_2026_CUTOVER_FLOOR,
) -> ReleaseVersion:
    ref_date = today or dt.datetime.now(dt.UTC).date()
    require(2000 <= ref_date.year <= 2099, f"Unsupported release year: {ref_date.year}")
    yy = ref_date.year % 100
    month = ref_date.month

    same_month_seqs = [
        parsed.seq
        for raw in existing_tags
        if (parsed := parse_release_tag(raw)) is not None and (parsed.yy, parsed.month) == (yy, month)
    ]
    next_seq = (max(same_month_seqs) + 1) if same_month_seqs else 1
    if (yy, month) == (26, 11):
        next_seq = max(next_seq, nov_2026_floor)
    require(1 <= next_seq <= 9999, f"Monthly release sequence {next_seq} exceeds 9999.")
    return ReleaseVersion(yy=yy, month=month, seq=next_seq)


def format_dev_nightly_version(upcoming: ReleaseVersion | str, build_seq: int, short_sha: str = "") -> str:
    parsed = upcoming if isinstance(upcoming, ReleaseVersion) else parse_yymn(upcoming)
    require(isinstance(build_seq, int) and build_seq >= 1, "Dev nightly build_seq must be >= 1.")
    suffix = f"{parsed}-dev.{build_seq}"
    if short_sha:
        cleaned_sha = short_sha.strip().lower()
        require(bool(re.fullmatch(r"[0-9a-f]{7,12}", cleaned_sha)), f"Invalid short SHA '{short_sha}'.")
        return f"{suffix}+{cleaned_sha}"
    return suffix


def compute_android_version_code(
    version: ReleaseVersion | str,
    *,
    resubmit_slot: int = 0,
    previous_version_code: int | None = None,
) -> int:
    """Compute monotonic Play Store versionCode: YY * 10_000_000 + M * 100_000 + N * 10 + R.

    Supports up to 9,999 release cuts per month and 10 native Store submissions (R = 0..9)
    on the same YY.M.N marketing version without burning the next web/backend train number.
    """
    parsed = version if isinstance(version, ReleaseVersion) else parse_yymn(version)
    require(
        isinstance(resubmit_slot, int) and not isinstance(resubmit_slot, bool) and 0 <= resubmit_slot <= 9,
        "Android Store resubmit_slot must be an integer between 0 and 9.",
    )
    require(1 <= parsed.seq <= 9999, f"Release sequence {parsed.seq} out of Play versionCode bounds (1..9999).")
    code = parsed.yy * 10_000_000 + parsed.month * 100_000 + parsed.seq * 10 + resubmit_slot
    require(code < MAX_PLAY_VERSION_CODE, f"Computed Android versionCode {code} exceeds Google Play limit.")
    if previous_version_code is not None:
        require(
            code > previous_version_code,
            f"Android versionCode {code} must strictly exceed previous versionCode {previous_version_code}.",
        )
    return code


def validate_partial_plan_switches(plans: list[dict[str, Any]]) -> list[str]:
    """Verify every incomplete multi-step Project 79 plan is switched OFF outside Dev."""
    verified_switches: list[str] = []
    for plan in plans:
        issue = str(plan.get("issue") or plan.get("title") or "unknown-plan").strip()
        completed = int(plan.get("completed_steps", 0))
        total = int(plan.get("total_steps", 0))
        require(total >= 1 and 0 <= completed <= total, f"Invalid step counts ({completed}/{total}) on plan {issue}.")
        if completed == total or completed == 0:
            continue
        if bool(plan.get("backend_internal_only", False)):
            continue
        switch_name = str(plan.get("switch_name") or "").strip()
        disabled_outside_dev = plan.get("disabled_outside_dev") is True
        require(
            bool(switch_name) and disabled_outside_dev,
            f"Incomplete multi-step plan {issue} ({completed}/{total} steps) cannot promote without an active "
            f"off-by-default runtime switch in UAT and Production.",
        )
        if switch_name not in verified_switches:
            verified_switches.append(switch_name)
    return sorted(verified_switches)


def build_release_bundle_manifest(
    *,
    version: ReleaseVersion | str,
    source_sha: str,
    web_image_digest: str,
    backend_image_digest: str,
    pod_image_digest: str,
    db_schema_version: int,
    ios_min_version: str,
    android_min_version_code: int,
    plans: list[dict[str, Any]] | None = None,
    created_at: str | None = None,
) -> dict[str, Any]:
    parsed = version if isinstance(version, ReleaseVersion) else parse_yymn(version)
    require(bool(SHA40_RE.fullmatch(source_sha)), f"Invalid 40-char source SHA '{source_sha}'.")
    for label, digest in (
        ("web_image_digest", web_image_digest),
        ("backend_image_digest", backend_image_digest),
        ("pod_image_digest", pod_image_digest),
    ):
        require(bool(DIGEST_RE.fullmatch(digest)), f"Invalid immutable {label} '{digest}'.")
    require(isinstance(db_schema_version, int) and db_schema_version >= 1, "db_schema_version must be >= 1.")
    parse_yymn(ios_min_version) if STRICT_YYMN_RE.fullmatch(ios_min_version) else require(
        bool(re.fullmatch(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)", ios_min_version)),
        f"Invalid ios_min_version '{ios_min_version}'.",
    )
    require(isinstance(android_min_version_code, int) and android_min_version_code >= 1, "Invalid Android floor.")
    verified_switches = validate_partial_plan_switches(plans or [])

    core_payload = {
        "schema": "hussh-release-bundle-v1",
        "version": str(parsed),
        "git_tag": parsed.git_tag,
        "train_tag": parsed.train_tag,
        "source_sha": source_sha,
        "artifacts": {
            "web_image_digest": web_image_digest,
            "backend_image_digest": backend_image_digest,
            "pod_image_digest": pod_image_digest,
        },
        "compatibility": {
            "db_schema_version": db_schema_version,
            "ios_min_version": ios_min_version,
            "android_min_version_code": android_min_version_code,
            "android_release_version_code": compute_android_version_code(parsed, resubmit_slot=0),
        },
        "verified_off_switches": verified_switches,
        "release_timezone": CANONICAL_RELEASE_TIMEZONE,
        "created_at": created_at or dt.datetime.now(dt.UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z"),
    }
    digest = hashlib.sha256(json.dumps(core_payload, sort_keys=True).encode("utf-8")).hexdigest()
    return {**core_payload, "bundle_sha256": digest}


def classify_ring_status(ring: dict[str, Any]) -> str:
    """Compute honest ring status across Web, Backend, Pod, branch tip, and traffic posture."""
    posture = str(ring.get("posture") or "live")
    web_sha = str(ring.get("web_sha") or "")
    backend_sha = str(ring.get("backend_sha") or "")
    target_sha = str(ring.get("branch_sha") or "")
    if posture == "stage_dark":
        warm = ring.get("warm_pods")
        public = ring.get("public_traffic_percent")
        if type(warm) is not int or warm < 0 or type(public) is not int or public != 0:
            return "DARK_STAGE_UNVERIFIED"
        if web_sha and backend_sha and web_sha != backend_sha:
            return "SPLIT_SERVICE"
        if warm == 0:
            return "DARK_STAGE_COLD_READY"
        return "DARK_STAGE_WARM"
    if web_sha and backend_sha and web_sha != backend_sha:
        return "SPLIT_SERVICE"
    if bool(ring.get("hotfix_diverged", False)):
        return "HOTFIX_DIVERGED"
    if bool(ring.get("hold_active", False)) and target_sha and web_sha and web_sha != target_sha:
        return "HELD_ON_BASELINE"
    if target_sha and web_sha and web_sha != target_sha:
        return "DEPLOY_PENDING"
    return "IN_SYNC"


def _shown(value: Any) -> Any:
    """A missing measurement must never look like a measured zero."""
    return "unverified" if value is None else value


def _runtime_lines(rings: list[dict[str, Any]]) -> list[str]:
    lines = [
        "",
        "| Ring | Private Agent Image | Text Model | Payment Modes |",
        "| :--- | :--- | :--- | :--- |",
    ]
    for ring in rings:
        modes = ring.get("payment_modes") or {}
        shown = ", ".join(f"`{name}={mode}`" for name, mode in sorted(modes.items())) or "`unverified`"
        lines.append(
            f"| **{ring.get('name', 'Unknown')}** | `{_shown(ring.get('pod_image'))}` | "
            f"`{_shown(ring.get('text_model'))}` | {shown} |"
        )
    return lines


def _staging_lines(rings: list[dict[str, Any]]) -> list[str]:
    """Summarize observed state, never turn placement into a release approval."""
    by_env = {ring.get("environment"): ring for ring in rings}
    stage = by_env.get("stage_dark", {})
    modes = stage.get("payment_modes") or {}
    missing = [
        label for field, label in (
            ("warm_pods", "pool"), ("pod_image", "image"), ("text_model", "model"),
            ("payment_modes", "payments"), ("public_traffic_percent", "traffic"),
        ) if stage.get(field) in (None, "", {})
    ]
    if stage.get("public_traffic_percent") not in (0, None):
        sandbox = "Check public traffic immediately"
    elif missing:
        sandbox = "Verify " + ", ".join(missing)
    elif stage.get("status") == "SPLIT_SERVICE":
        sandbox = "Reconcile Web and API sources"
    else:
        sandbox = "Check isolation, leases and rollback"
    review = sorted(k for k, v in modes.items() if v not in ("live", "test"))
    payment = "Review " + ", ".join(review) if review else "Verify intended modes before promotion"
    return [
        "",
        "### Team & EPIC staging readiness",
        "",
        "| Owner and EPIC | Last recorded | Evidence needed |",
        "| :--- | :--- | :--- |",
        f"| One #10800 | UAT `{_shown(by_env.get('uat', {}).get('version'))}` | Signed-in journeys |",
        f"| Sandbox #9744 | Stage `{_shown(stage.get('version'))}` | {sandbox} |",
        f"| Release #10174 | `{_shown(stage.get('status'))}` | {payment} |",
    ]


def render_control_center_markdown(snapshot: dict[str, Any]) -> str:
    """One issue body for operators and one compatible snapshot for dashboard readers."""
    updated_at = snapshot.get("updated_at") or dt.datetime.now(dt.UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    next_version = snapshot.get("next_version", "26.11.50")
    rings = [{**r, "status": r.get("status") or classify_ring_status(r)} for r in snapshot.get("rings", [])]
    stores: list[dict[str, Any]] = snapshot.get("mobile_stores", [])
    plans: list[dict[str, Any]] = snapshot.get("active_plans", [])
    rehearsal: dict[str, Any] = snapshot.get("production_rehearsal", {})
    operator_notice = str(snapshot.get("operator_notice") or "").strip()
    lines = [
        "# Hussh Release Control Center",
        "",
        f"**Last Updated:** `{updated_at}` ({CANONICAL_RELEASE_TIMEZONE}) · Next `v{next_version}` · "
        "[Metrics](https://metrics.hussh.si/releases) · [Project 79](https://github.com/orgs/hushh-labs/projects/79)",
        "",
        operator_notice or "> **Immutable Bundle & Dark-Stage Contract** Keep dark traffic at 0% pending approval.",
        "",
        "## 1. Live Environment Ring Matrix",
        "",
        "| Ring | Serving version | Status | Traffic | Target warm pods | Source schema |",
        "| :--- | :--- | :--- | ---: | ---: | ---: |",
    ]
    for ring in rings:
        percent = ring.get("public_traffic_percent")
        traffic = f"{percent}%" if percent is not None else "unverified"
        lines.append(
            f"| **{ring.get('name', 'Unknown')}** | `{_shown(ring.get('version'))}` | `{ring['status']}` | "
            f"{traffic} | `{_shown(ring.get('warm_pods'))}` | `{_shown(ring.get('db_schema'))}` |"
        )
    lines.extend(_runtime_lines(rings))
    lines.extend(_staging_lines(rings))
    lines.extend([
        "",
        "## 2. Mobile Store Channels",
        "",
        "| Channel | Version | Build | Status |",
        "| :--- | :--- | :--- | :--- |",
    ])
    for store in stores:
        lines.append(
            f"| **{store.get('channel', 'Store')}** | `{_shown(store.get('version'))}` | "
            f"`{_shown(store.get('build_code'))}` | `{_shown(store.get('status'))}` |"
        )
    lines.extend([
        "",
        "<details><summary>Serving revisions and store notes</summary>",
        "",
        "| Ring | Web | API | Target warm pods |",
        "| :--- | :--- | :--- | ---: |",
    ])
    for ring in rings:
        lines.append(
            f"| {ring.get('name', 'Unknown')} | `{_shown(ring.get('web_revision'))}` | "
            f"`{_shown(ring.get('backend_revision'))}` | `{_shown(ring.get('warm_pods'))}` |"
        )
    lines.append("")
    for store in stores:
        if store.get("notes"):
            lines.append(f"- **{store.get('channel', 'Store')}** {store['notes']}")
    lines.extend(["", "</details>"])

    lines.extend(
        [
            "",
            "## 3. Active Milestone Initiatives (Project 79)",
            "",
            "| Initiative | Target Milestone | Progress | Multi-Step Switch Outside Dev |",
            "| :--- | :--- | :--- | :--- |",
        ]
    )
    if plans:
        for plan in plans:
            done = plan.get("completed_steps", 0)
            total = plan.get("total_steps", 1)
            switch_state = (
                f"`{plan['switch_name']}` = OFF"
                if plan.get("switch_name") and done < total
                else ("Ready (`N/N`)" if done == total else "Internal / Gated")
            )
            lines.append(
                f"| {plan.get('title', 'Plan')} | `{plan.get('milestone', next_version)}` | "
                f"`{done}/{total}` | {switch_state} |"
            )
    else:
        lines.append("| No milestone recorded | | | |")

    # Keep a stable section boundary for keep_operator_plans even on a new board.
    lines.extend(["", "## 4. Production checks", ""])
    if rehearsal:
        lines.extend([
            "<details><summary>Operator rehearsal notes</summary>",
            "",
            *[f"- **{key.replace('_', ' ').capitalize()}** {value}" for key, value in rehearsal.items()],
            "",
            "</details>",
        ])
    else:
        lines.append("No rehearsal recorded.")

    normalized = {
        **snapshot,
        "updated_at": updated_at,
        "next_version": next_version,
        "rings": rings,
    }
    lines.extend(
        [
            "",
            SNAPSHOT_MARKER_PREFIX + json.dumps(normalized, indent=2, sort_keys=True) + SNAPSHOT_MARKER_SUFFIX,
        ]
    )
    return "\n".join(lines) + "\n"


def extract_snapshot_from_markdown(body: str) -> dict[str, Any] | None:
    start = body.find(SNAPSHOT_MARKER_PREFIX)
    if start < 0:
        return None
    content_start = start + len(SNAPSHOT_MARKER_PREFIX)
    end = body.find(SNAPSHOT_MARKER_SUFFIX, content_start)
    if end < 0:
        return None
    return json.loads(body[content_start:end])


def _git_tags(repo_root: Path) -> list[str]:
    proc = subprocess.run(
        ["git", "-C", str(repo_root), "tag", "-l"],
        text=True,
        capture_output=True,
        check=True,
    )
    return [line.strip() for line in proc.stdout.splitlines() if line.strip()]


def _git_show_optional(repo_root: Path, git_ref: str, rel_path: str) -> str | None:
    proc = subprocess.run(
        ["git", "-C", str(repo_root), "show", f"{git_ref}:{rel_path}"],
        text=True,
        capture_output=True,
        check=False,
    )
    if proc.returncode != 0:
        return None
    return proc.stdout


def _read_optional_file(repo_root: Path, rel_path: str) -> str | None:
    path = repo_root / rel_path
    if not path.is_file():
        return None
    return path.read_text(encoding="utf-8")


def load_canonical_release_config(repo_root: Path, *, raw_text: str | None = None) -> dict[str, Any]:
    text = raw_text if raw_text is not None else _read_optional_file(repo_root, CANONICAL_VERSION_REL)
    require(text is not None, f"Missing canonical release version file: {CANONICAL_VERSION_REL}")
    assert text is not None
    try:
        payload = json.loads(text)
    except json.JSONDecodeError as exc:
        raise UnsafeReleaseBundle(f"Invalid JSON in {CANONICAL_VERSION_REL}: {exc}") from exc
    require(isinstance(payload, dict), f"{CANONICAL_VERSION_REL} must be a JSON object.")
    timezone = str(payload.get("timezone") or "").strip()
    require(
        timezone == CANONICAL_RELEASE_TIMEZONE,
        f"Invalid release timezone '{timezone}' in {CANONICAL_VERSION_REL}; must be '{CANONICAL_RELEASE_TIMEZONE}'.",
    )
    version = parse_yymn(str(payload.get("version") or ""))
    resubmit_slot = payload.get("android_resubmit_slot", 0)
    prev_code = payload.get("previous_android_version_code")
    if prev_code is not None:
        require(
            isinstance(prev_code, int) and not isinstance(prev_code, bool) and prev_code >= 0,
            f"Invalid previous_android_version_code in {CANONICAL_VERSION_REL}.",
        )
    android_code = compute_android_version_code(
        version,
        resubmit_slot=resubmit_slot,
        previous_version_code=prev_code if prev_code else None,
    )
    return {
        **payload,
        "version": str(version),
        "timezone": timezone,
        "parsed": version,
        "android_resubmit_slot": resubmit_slot,
        "android_version_code": android_code,
    }


def _parse_pbxproj_shipping_versions(pbxproj_text: str) -> list[tuple[str, str]]:
    found: list[tuple[str, str]] = []
    for match in PBX_BUILD_SETTINGS_RE.finditer(pbxproj_text):
        body = match.group(2)
        bundle_match = PBX_BUNDLE_ID_RE.search(body)
        if not bundle_match:
            continue
        bundle_id = bundle_match.group(1).strip().strip('"')
        if bundle_id not in IOS_SHIPPING_BUNDLE_IDS:
            continue
        ver_match = PBX_MARKETING_RE.search(body)
        found.append((bundle_id, ver_match.group(2).strip().strip('"') if ver_match else ""))
    return found


def evaluate_surface_version_texts(texts: dict[str, str | None]) -> dict[str, Any]:
    """Validate every shipping surface manifest against config/release-version.json."""
    errors: list[str] = []
    surfaces: dict[str, Any] = {}

    raw_canonical = texts.get(CANONICAL_VERSION_REL)
    if raw_canonical is None:
        return {
            "ok": False,
            "canonical_present": False,
            "canonical_version": "",
            "expected_android_version_code": None,
            "surfaces": {},
            "errors": [f"Missing canonical release version source: {CANONICAL_VERSION_REL}"],
        }

    try:
        canonical = load_canonical_release_config(Path("."), raw_text=raw_canonical)
    except UnsafeReleaseBundle as exc:
        return {
            "ok": False,
            "canonical_present": True,
            "canonical_version": "",
            "expected_android_version_code": None,
            "surfaces": {},
            "errors": [str(exc)],
        }

    expected_version = canonical["version"]
    expected_android_code = canonical["android_version_code"]
    surfaces["canonical"] = {
        "path": CANONICAL_VERSION_REL,
        "version": expected_version,
        "android_resubmit_slot": canonical["android_resubmit_slot"],
        "android_version_code": expected_android_code,
    }

    # 1. Web package.json + package-lock.json
    web_pkg_raw = texts.get(WEB_PACKAGE_JSON_REL)
    if web_pkg_raw is None:
        errors.append(f"Missing {WEB_PACKAGE_JSON_REL}")
    else:
        web_version = str(json.loads(web_pkg_raw).get("version") or "")
        surfaces["web"] = {"path": WEB_PACKAGE_JSON_REL, "version": web_version}
        if web_version != expected_version:
            errors.append(
                f"{WEB_PACKAGE_JSON_REL} version '{web_version}' != canonical '{expected_version}'"
            )

    web_lock_raw = texts.get(WEB_PACKAGE_LOCK_REL)
    if web_lock_raw is not None:
        lock_doc = json.loads(web_lock_raw)
        top_ver = str(lock_doc.get("version") or "")
        root_pkg_ver = str(((lock_doc.get("packages") or {}).get("") or {}).get("version") or "")
        surfaces["web_lock"] = {
            "path": WEB_PACKAGE_LOCK_REL,
            "version": top_ver,
            "root_package_version": root_pkg_ver,
        }
        if top_ver != expected_version or root_pkg_ver != expected_version:
            errors.append(
                f"{WEB_PACKAGE_LOCK_REL} version ({top_ver!r}/{root_pkg_ver!r}) != canonical '{expected_version}'"
            )

    # 2. Backend pyproject.toml + uv.lock
    pyproject_raw = texts.get(BACKEND_PYPROJECT_REL)
    if pyproject_raw is None:
        errors.append(f"Missing {BACKEND_PYPROJECT_REL}")
    else:
        m_py = PYPROJECT_VERSION_RE.search(pyproject_raw)
        py_version = m_py.group(2) if m_py else ""
        surfaces["backend"] = {"path": BACKEND_PYPROJECT_REL, "version": py_version}
        if py_version != expected_version:
            errors.append(
                f"{BACKEND_PYPROJECT_REL} version '{py_version}' != canonical '{expected_version}'"
            )

    uv_lock_raw = texts.get(BACKEND_UV_LOCK_REL)
    if uv_lock_raw is not None:
        m_uv = UV_LOCK_PKG_VERSION_RE.search(uv_lock_raw)
        uv_version = m_uv.group(2) if m_uv else ""
        surfaces["backend_lock"] = {"path": BACKEND_UV_LOCK_REL, "version": uv_version}
        if uv_version != expected_version:
            errors.append(
                f"{BACKEND_UV_LOCK_REL} hushh-consent-protocol version '{uv_version}' != canonical '{expected_version}'"
            )

    # 3. Private Pod release manifest (exact canonical YY.M.N or YY.M.N-dev.<seq>)
    pod_raw = texts.get(POD_RELEASE_JSON_REL)
    if pod_raw is None:
        errors.append(f"Missing {POD_RELEASE_JSON_REL}")
    else:
        pod_version = str(json.loads(pod_raw).get("version") or "")
        surfaces["pod"] = {"path": POD_RELEASE_JSON_REL, "version": pod_version}
        pod_dev_re = re.compile(rf"^{re.escape(expected_version)}(?:-dev\.[1-9][0-9]*)?$")
        if not pod_dev_re.fullmatch(pod_version):
            errors.append(
                f"{POD_RELEASE_JSON_REL} version '{pod_version}' does not match canonical '{expected_version}' "
                f"(or '{expected_version}-dev.<N>')"
            )

    # 4. iOS shipping targets (com.hushh.app + com.hushh.app.ChatNotificationService)
    pbx_raw = texts.get(IOS_PBXPROJ_REL)
    if pbx_raw is None:
        errors.append(f"Missing {IOS_PBXPROJ_REL}")
    else:
        ios_entries = _parse_pbxproj_shipping_versions(pbx_raw)
        surfaces["ios"] = {
            "path": IOS_PBXPROJ_REL,
            "targets": [{"bundle_id": bid, "marketing_version": ver} for bid, ver in ios_entries],
        }
        seen_bundles = {bid for bid, _ in ios_entries}
        missing_bundles = sorted(IOS_SHIPPING_BUNDLE_IDS - seen_bundles)
        if missing_bundles:
            errors.append(
                f"{IOS_PBXPROJ_REL} missing shipping bundle target(s): {', '.join(missing_bundles)}"
            )
        for bid, ver in ios_entries:
            if ver != expected_version:
                errors.append(
                    f"{IOS_PBXPROJ_REL} target '{bid}' MARKETING_VERSION '{ver}' != canonical '{expected_version}'"
                )

    # 4b. @hushh/morphy workspace package (optional surface)
    morphy_raw = texts.get(MORPHY_PACKAGE_JSON_REL)
    if morphy_raw is not None:
        morphy_version = str(json.loads(morphy_raw).get("version") or "")
        surfaces["morphy"] = {"path": MORPHY_PACKAGE_JSON_REL, "version": morphy_version}
        if morphy_version != expected_version:
            errors.append(
                f"{MORPHY_PACKAGE_JSON_REL} version '{morphy_version}' != canonical '{expected_version}'"
            )

    # 5. Android build.gradle (versionName + deterministic YYMMNNNNR versionCode)
    gradle_raw = texts.get(ANDROID_BUILD_GRADLE_REL)
    if gradle_raw is None:
        errors.append(f"Missing {ANDROID_BUILD_GRADLE_REL}")
    else:
        m_name = GRADLE_VERSION_NAME_RE.search(gradle_raw)
        m_code = GRADLE_VERSION_CODE_RE.search(gradle_raw)
        android_name = m_name.group(2) if m_name else ""
        android_code = int(m_code.group(2)) if m_code else 0
        surfaces["android"] = {
            "path": ANDROID_BUILD_GRADLE_REL,
            "version_name": android_name,
            "version_code": android_code,
        }
        if android_name != expected_version:
            errors.append(
                f"{ANDROID_BUILD_GRADLE_REL} versionName '{android_name}' != canonical '{expected_version}'"
            )
        if android_code != expected_android_code:
            errors.append(
                f"{ANDROID_BUILD_GRADLE_REL} versionCode {android_code} != expected {expected_android_code} "
                f"(derived from canonical '{expected_version}' slot {canonical['android_resubmit_slot']})"
            )

    return {
        "ok": len(errors) == 0,
        "canonical_present": True,
        "canonical_version": expected_version,
        "release_timezone": canonical["timezone"],
        "expected_android_version_code": expected_android_code,
        "surfaces": surfaces,
        "errors": errors,
    }


def verify_version_parity(repo_root: Path) -> dict[str, Any]:
    rel_paths = (
        CANONICAL_VERSION_REL,
        WEB_PACKAGE_JSON_REL,
        WEB_PACKAGE_LOCK_REL,
        MORPHY_PACKAGE_JSON_REL,
        BACKEND_PYPROJECT_REL,
        BACKEND_UV_LOCK_REL,
        POD_RELEASE_JSON_REL,
        IOS_PBXPROJ_REL,
        ANDROID_BUILD_GRADLE_REL,
    )
    texts = {rel: _read_optional_file(repo_root, rel) for rel in rel_paths}
    return evaluate_surface_version_texts(texts)


def verify_version_parity_at_ref(repo_root: Path, git_ref: str) -> dict[str, Any]:
    rel_paths = (
        CANONICAL_VERSION_REL,
        WEB_PACKAGE_JSON_REL,
        WEB_PACKAGE_LOCK_REL,
        MORPHY_PACKAGE_JSON_REL,
        BACKEND_PYPROJECT_REL,
        BACKEND_UV_LOCK_REL,
        POD_RELEASE_JSON_REL,
        IOS_PBXPROJ_REL,
        ANDROID_BUILD_GRADLE_REL,
    )
    texts = {rel: _git_show_optional(repo_root, git_ref, rel) for rel in rel_paths}
    return evaluate_surface_version_texts(texts)


def _replace_once(pattern: re.Pattern[str], replacement: str, text: str, label: str) -> str:
    updated, count = pattern.subn(replacement, text, count=1)
    require(count == 1, f"Failed to locate unique version field in {label}.")
    return updated


def sync_versions(
    repo_root: Path,
    *,
    target_version: str | None = None,
    resubmit_slot: int | None = None,
) -> dict[str, Any]:
    """Synchronize all shipping manifests and lockfiles to config/release-version.json."""
    canonical_path = repo_root / CANONICAL_VERSION_REL
    current = load_canonical_release_config(repo_root)

    if target_version is not None:
        parsed_target = parse_yymn(target_version)
        new_version = str(parsed_target)
        new_slot = 0 if resubmit_slot is None else resubmit_slot
        prev_code = current.get("previous_android_version_code") or 0
        if new_version != current["version"]:
            prev_code = max(prev_code, int(current["android_version_code"]))
    else:
        new_version = current["version"]
        new_slot = current["android_resubmit_slot"] if resubmit_slot is None else resubmit_slot
        prev_code = current.get("previous_android_version_code")

    new_android_code = compute_android_version_code(
        new_version,
        resubmit_slot=new_slot,
        previous_version_code=prev_code if prev_code else None,
    )

    updated_canonical = {
        "schema": current.get("schema", "hussh-release-version-v1"),
        "version": new_version,
        "timezone": CANONICAL_RELEASE_TIMEZONE,
        "android_resubmit_slot": new_slot,
        "previous_android_version_code": prev_code if prev_code is not None else 0,
        "notes": current.get(
            "notes",
            "Canonical uniform YY.M.N release version and UTC clock across Web, Backend, Private Pods, iOS, and Android.",
        ),
    }
    canonical_path.write_text(json.dumps(updated_canonical, indent=2) + "\n", encoding="utf-8")

    # 1. Web package.json
    web_pkg_path = repo_root / WEB_PACKAGE_JSON_REL
    if web_pkg_path.is_file():
        pkg_re = re.compile(r'("name"\s*:\s*"hushh-webapp"\s*,\s*\n\s*"version"\s*:\s*")([^"]+)(")')
        web_pkg_path.write_text(
            _replace_once(pkg_re, rf"\g<1>{new_version}\g<3>", web_pkg_path.read_text(encoding="utf-8"), WEB_PACKAGE_JSON_REL),
            encoding="utf-8",
        )

    # 1b. @hushh/morphy package.json
    morphy_pkg_path = repo_root / MORPHY_PACKAGE_JSON_REL
    if morphy_pkg_path.is_file():
        morphy_re = re.compile(r'("name"\s*:\s*"@hushh/morphy"\s*,\s*\n\s*"version"\s*:\s*")([^"]+)(")')
        morphy_pkg_path.write_text(
            _replace_once(morphy_re, rf"\g<1>{new_version}\g<3>", morphy_pkg_path.read_text(encoding="utf-8"), MORPHY_PACKAGE_JSON_REL),
            encoding="utf-8",
        )

    # 2. Web package-lock.json (top-level + root "" package entry)
    web_lock_path = repo_root / WEB_PACKAGE_LOCK_REL
    if web_lock_path.is_file():
        lock_text = web_lock_path.read_text(encoding="utf-8")
        top_re = re.compile(r'(\A\{\s*\n\s*"name"\s*:\s*"hushh-webapp"\s*,\s*\n\s*"version"\s*:\s*")([^"]+)(")')
        root_re = re.compile(r'(""\s*:\s*\{\s*\n\s*"name"\s*:\s*"hushh-webapp"\s*,\s*\n\s*"version"\s*:\s*")([^"]+)(")')
        lock_text = _replace_once(top_re, rf"\g<1>{new_version}\g<3>", lock_text, f"{WEB_PACKAGE_LOCK_REL} (top)")
        lock_text = _replace_once(root_re, rf"\g<1>{new_version}\g<3>", lock_text, f"{WEB_PACKAGE_LOCK_REL} (root)")
        web_lock_path.write_text(lock_text, encoding="utf-8")

    # 3. Backend pyproject.toml
    pyproject_path = repo_root / BACKEND_PYPROJECT_REL
    if pyproject_path.is_file():
        pyproject_path.write_text(
            _replace_once(
                PYPROJECT_VERSION_RE,
                rf"\g<1>{new_version}\g<3>",
                pyproject_path.read_text(encoding="utf-8"),
                BACKEND_PYPROJECT_REL,
            ),
            encoding="utf-8",
        )

    # 4. Backend uv.lock
    uv_lock_path = repo_root / BACKEND_UV_LOCK_REL
    if uv_lock_path.is_file():
        uv_lock_path.write_text(
            _replace_once(
                UV_LOCK_PKG_VERSION_RE,
                rf"\g<1>{new_version}\g<3>",
                uv_lock_path.read_text(encoding="utf-8"),
                BACKEND_UV_LOCK_REL,
            ),
            encoding="utf-8",
        )

    # 5. Private Pod release manifest
    pod_path = repo_root / POD_RELEASE_JSON_REL
    if pod_path.is_file():
        pod_re = re.compile(r'("version"\s*:\s*")([^"]+)(")')
        pod_path.write_text(
            _replace_once(pod_re, rf"\g<1>{new_version}\g<3>", pod_path.read_text(encoding="utf-8"), POD_RELEASE_JSON_REL),
            encoding="utf-8",
        )

    # 6. iOS project.pbxproj shipping targets only
    pbx_path = repo_root / IOS_PBXPROJ_REL
    if pbx_path.is_file():
        pbx_text = pbx_path.read_text(encoding="utf-8")
        replaced_targets = 0

        def _rewrite_pbx_block(match: re.Match[str]) -> str:
            nonlocal replaced_targets
            prefix, body, suffix = match.group(1), match.group(2), match.group(3)
            bundle_match = PBX_BUNDLE_ID_RE.search(body)
            if not bundle_match:
                return match.group(0)
            bundle_id = bundle_match.group(1).strip().strip('"')
            if bundle_id not in IOS_SHIPPING_BUNDLE_IDS:
                return match.group(0)
            new_body, count = PBX_MARKETING_RE.subn(rf"\g<1>{new_version}\g<3>", body, count=1)
            if count == 1:
                replaced_targets += 1
            return f"{prefix}{new_body}{suffix}"

        updated_pbx = PBX_BUILD_SETTINGS_RE.sub(_rewrite_pbx_block, pbx_text)
        require(replaced_targets >= 2, f"Expected at least 2 shipping targets in {IOS_PBXPROJ_REL}, updated {replaced_targets}.")
        pbx_path.write_text(updated_pbx, encoding="utf-8")

    # 7. Android build.gradle
    gradle_path = repo_root / ANDROID_BUILD_GRADLE_REL
    if gradle_path.is_file():
        gradle_text = gradle_path.read_text(encoding="utf-8")
        gradle_text = _replace_once(
            GRADLE_VERSION_CODE_RE,
            rf"\g<1>{new_android_code}",
            gradle_text,
            f"{ANDROID_BUILD_GRADLE_REL} (versionCode)",
        )
        gradle_text = _replace_once(
            GRADLE_VERSION_NAME_RE,
            rf"\g<1>{new_version}\g<3>",
            gradle_text,
            f"{ANDROID_BUILD_GRADLE_REL} (versionName)",
        )
        gradle_path.write_text(gradle_text, encoding="utf-8")

    return verify_version_parity(repo_root)


def resolve_runtime_version(
    repo_root: Path,
    *,
    channel: str = "prod",
    build_seq: int = 1,
    short_sha: str = "",
) -> dict[str, Any]:
    canonical = load_canonical_release_config(repo_root)
    base_version = canonical["version"]
    normalized_channel = channel.strip().lower()
    require(normalized_channel in ("dev", "uat", "prod", "production"), f"Unsupported release channel: {channel}")
    if normalized_channel == "dev":
        display = format_dev_nightly_version(base_version, build_seq=build_seq, short_sha=short_sha)
    else:
        display = base_version
    return {
        "channel": normalized_channel,
        "canonical_version": base_version,
        "runtime_version": display,
        "release_timezone": canonical["timezone"],
        "git_tag": f"v{base_version}",
        "train_tag": f"train/{base_version}",
        "android_version_code": canonical["android_version_code"],
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Hussh YY.M.N Release Version & Ring Control CLI")
    sub = parser.add_subparsers(dest="command", required=True)

    p_next = sub.add_parser("next-version", help="Compute the next sequential YY.M.N release version")
    p_next.add_argument("--date", help="ISO date override (YYYY-MM-DD)")
    p_next.add_argument("--json", action="store_true", help="Output JSON")

    p_verify = sub.add_parser("verify-versions", help="Verify zero version drift across all shipping surfaces")
    p_verify.add_argument("--git-ref", help="Optional git ref to inspect instead of the working tree")
    p_verify.add_argument("--json", action="store_true", help="Output JSON")

    p_sync = sub.add_parser("sync-versions", help="Sync all shipping manifests and lockfiles to config/release-version.json")
    p_sync.add_argument("--json", action="store_true", help="Output JSON")

    p_bump = sub.add_parser("bump", help="Bump config/release-version.json and atomically sync all shipping manifests")
    p_bump.add_argument("target", nargs="?", help="Explicit YY.M.N version (or omit with --next)")
    p_bump.add_argument("--next", action="store_true", dest="use_next", help="Compute the next sequential YY.M.N version")
    p_bump.add_argument("--date", help="ISO date override when using --next (YYYY-MM-DD)")
    p_bump.add_argument("--resubmit-slot", type=int, default=None, help="Optional Android Store resubmit slot (0..9)")
    p_bump.add_argument("--json", action="store_true", help="Output JSON")

    p_resolve = sub.add_parser("resolve-version", help="Resolve runtime release version for a target ring")
    p_resolve.add_argument("--channel", choices=("dev", "uat", "prod", "production"), default="prod")
    p_resolve.add_argument("--build-seq", type=int, default=1, help="Dev nightly build sequence (>= 1)")
    p_resolve.add_argument("--sha", default="", help="Optional commit SHA (first 8 hex chars stamped on Dev)")
    p_resolve.add_argument("--json", action="store_true", help="Output JSON")

    p_code = sub.add_parser("android-code", help="Compute deterministic Android Play Store versionCode")
    p_code.add_argument("version", help="YY.M.N version string (for example 26.12.1)")
    p_code.add_argument("--resubmit-slot", type=int, default=0, help="Native Store resubmit slot (0..9)")
    p_code.add_argument("--previous-code", type=int, default=None, help="Optional prior Play versionCode floor")

    p_render = sub.add_parser("render-control-center", help="Render Release Control Center Markdown from snapshot JSON")
    p_render.add_argument("--snapshot", required=True, help="Path to input snapshot JSON")
    p_render.add_argument("--output", help="Optional output markdown file path")

    args = parser.parse_args(argv)
    repo_root = Path(__file__).resolve().parents[2]

    if args.command == "next-version":
        ref_date = dt.date.fromisoformat(args.date) if args.date else None
        tags = _git_tags(repo_root)
        if (repo_root / CANONICAL_VERSION_REL).is_file():
            try:
                cur = load_canonical_release_config(repo_root)["version"]
                tags.append(f"v{cur}")
            except UnsafeReleaseBundle:
                pass
        ver = next_yymn_version(tags, today=ref_date)
        if args.json:
            print(
                json.dumps(
                    {
                        **asdict(ver),
                        "version": str(ver),
                        "release_timezone": CANONICAL_RELEASE_TIMEZONE,
                        "git_tag": ver.git_tag,
                        "train_tag": ver.train_tag,
                        "android_version_code": compute_android_version_code(ver),
                    }
                )
            )
        else:
            print(str(ver))
        return 0

    if args.command == "verify-versions":
        report = (
            verify_version_parity_at_ref(repo_root, args.git_ref)
            if args.git_ref
            else verify_version_parity(repo_root)
        )
        if args.json:
            print(json.dumps(report, indent=2))
        else:
            if report["ok"]:
                print(
                    f"OK: uniform release version {report['canonical_version']} "
                    f"(timezone {report['release_timezone']}, Android versionCode {report['expected_android_version_code']}) "
                    f"verified across all surfaces."
                )
            else:
                print(
                    f"ERROR: release version drift detected (canonical={report['canonical_version'] or 'missing'}):",
                    file=sys.stderr,
                )
                for err in report["errors"]:
                    print(f"  - {err}", file=sys.stderr)
                print(
                    "Remediation: run './bin/hushh release sync-versions' (or './bin/hushh release bump <YY.M.N>') "
                    "instead of editing individual version manifests by hand.",
                    file=sys.stderr,
                )
        return 0 if report["ok"] else 1

    if args.command == "sync-versions":
        report = sync_versions(repo_root)
        if args.json:
            print(json.dumps(report, indent=2))
        else:
            print(
                f"Synced all shipping surfaces to {report['canonical_version']} "
                f"(Android versionCode {report['expected_android_version_code']})."
            )
        return 0 if report["ok"] else 1

    if args.command == "bump":
        if bool(args.target) == bool(args.use_next):
            parser.error("Provide either an explicit YY.M.N target or --next (not both).")
        if args.use_next:
            ref_date = dt.date.fromisoformat(args.date) if args.date else None
            tags = _git_tags(repo_root)
            if (repo_root / CANONICAL_VERSION_REL).is_file():
                cur = load_canonical_release_config(repo_root)["version"]
                tags.append(f"v{cur}")
            target = str(next_yymn_version(tags, today=ref_date))
        else:
            target = str(parse_yymn(args.target))
        report = sync_versions(repo_root, target_version=target, resubmit_slot=args.resubmit_slot)
        if args.json:
            print(json.dumps(report, indent=2))
        else:
            print(
                f"Bumped and synced all shipping surfaces to {report['canonical_version']} "
                f"(Android versionCode {report['expected_android_version_code']})."
            )
        return 0 if report["ok"] else 1

    if args.command == "resolve-version":
        short_sha = args.sha.strip()[:8] if args.sha else ""
        info = resolve_runtime_version(
            repo_root,
            channel=args.channel,
            build_seq=args.build_seq,
            short_sha=short_sha,
        )
        if args.json:
            print(json.dumps(info))
        else:
            print(info["runtime_version"])
        return 0

    if args.command == "android-code":
        print(
            compute_android_version_code(
                args.version,
                resubmit_slot=args.resubmit_slot,
                previous_version_code=args.previous_code,
            )
        )
        return 0

    if args.command == "render-control-center":
        snapshot = json.loads(Path(args.snapshot).read_text(encoding="utf-8"))
        rendered = render_control_center_markdown(snapshot)
        if args.output:
            Path(args.output).write_text(rendered, encoding="utf-8")
        else:
            sys.stdout.write(rendered)
        return 0

    return 1


if __name__ == "__main__":
    raise SystemExit(main())
