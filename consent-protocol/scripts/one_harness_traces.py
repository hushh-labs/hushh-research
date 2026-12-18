"""Run directories, redaction, scores and the held-out guard for One harness evals.

A live eval run writes one directory per candidate harness run, in the layout a
Meta-Harness-style proposer reads (arXiv 2603.28052): raw traces, not only scores.

    <root>/runs/<run_id>/                 tuning runs (proposers may read these)
    <root>/heldout/runs/<run_id>/         held-out runs (release gate only)
        manifest.json                     git SHA, model, harness hash, case set, account kind
        cases/<case_id>/<rep>.json        full request, model steps, tool calls, verdict
        scores.json                       accuracy, prompt tokens, first-token percentiles

The default root is ``~/.local/share/hushh-harness-evals``: outside every repository
and never uploaded. Directories are created ``0700`` and files ``0600`` for every
account kind; a run from the founder's signed-in account is marked
``account_kind=founder`` and refused on cloud-synced paths. Every record is redacted
for credentials and OAuth tokens before it is written. Tool results are truncated at
``RESULT_BYTE_CAP`` bytes of JSON.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import secrets
import subprocess
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal, cast

TRACE_SCHEMA_VERSION = "one.harness_trace.v1"
DEFAULT_TRACE_ROOT = Path.home() / ".local" / "share" / "hushh-harness-evals"
RESULT_BYTE_CAP = 16_384
CHARS_PER_TOKEN = 3.87  # Measured 2026-12-17 (scripts/measure_one_tool_surface.py).
DIR_MODE = 0o700
FILE_MODE = 0o600

AccountKind = Literal["synthetic", "founder"]
Split = Literal["tuning", "heldout"]
ACCOUNT_KINDS: tuple[AccountKind, ...] = ("synthetic", "founder")
SPLITS: tuple[Split, ...] = ("tuning", "heldout")

# Founder traces hold real mail, calendar and memory content. A synced folder uploads.
_SYNCED_PATH_MARKERS = (
    "/Library/CloudStorage/",
    "/Library/Mobile Documents/",
    "/Dropbox/",
    "/Google Drive/",
    "/OneDrive/",
    "/iCloud Drive/",
)


class HeldOutAccessError(RuntimeError):
    """A tuning run tried to read the release-gate-only case file."""


class TraceLocationError(RuntimeError):
    """The trace root would put traces in a repository or a synced folder."""


# ---------------------------------------------------------------------------
# Held-out guard
# ---------------------------------------------------------------------------


def load_case_payload(path: Path, split: Split) -> dict[str, Any]:
    """Load a case file for ``split``; the tuning split never opens a held-out file.

    The file's own header decides: ``split`` must equal the requested split, and a
    file marked ``release_gate_only`` is held-out whatever else it says. The header
    is checked before any case is returned, so a tuning process never holds
    held-out prompts in memory past this call.
    """
    if split not in SPLITS:
        raise ValueError(f"unknown split {split!r}")
    payload = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(payload, dict):
        raise ValueError("case file must be a JSON object")
    declared = payload.get("split")
    gated = payload.get("release_gate_only") is True or declared == "heldout"
    if split == "tuning" and gated:
        raise HeldOutAccessError(
            f"{Path(path).name} is release-gate only; tuning runs must not read it"
        )
    if split == "heldout" and not gated:
        raise ValueError(f"{Path(path).name} is not a held-out case file")
    if declared is not None and declared != split:
        raise ValueError(f"{Path(path).name} declares split {declared!r}, not {split!r}")
    return payload


# ---------------------------------------------------------------------------
# Redaction and truncation
# ---------------------------------------------------------------------------

REDACTED = "[REDACTED]"

_SECRET_VALUE_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "private_key",
        re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----", re.S),
    ),
    ("bearer", re.compile(r"(?i)\bbearer\s+[A-Za-z0-9._~+/=\-]{8,}")),
    ("jwt", re.compile(r"\beyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}")),
    ("google_oauth", re.compile(r"\bya29\.[A-Za-z0-9_\-.]{10,}")),
    ("google_refresh", re.compile(r"\b1//[A-Za-z0-9_\-]{20,}")),
    ("google_api_key", re.compile(r"\bAIza[A-Za-z0-9_\-]{35}")),
    ("stripe_key", re.compile(r"\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}")),
    ("api_key", re.compile(r"\bsk-[A-Za-z0-9_\-]{20,}")),
    ("github_token", re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})")),
    ("slack_token", re.compile(r"\bxox[abposr]-[A-Za-z0-9\-]{10,}")),
    ("aws_key", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("plaid_token", re.compile(r"\baccess-(?:sandbox|development|production)-[0-9a-f\-]{20,}")),
)
_SECRET_QUERY_PARAM = re.compile(
    r"(?i)([?&](?:access_token|refresh_token|id_token|token|api_key|key|code|client_secret"
    r"|sig|signature)=)[^&\s\"'<>]+"
)
_SECRET_KEY_FRAGMENTS = (
    "password",
    "passphrase",
    "secret",
    "api_key",
    "apikey",
    "authorization",
    "cookie",
    "credential",
    "private_key",
    "access_token",
    "refresh_token",
    "id_token",
    "auth_token",
    "session_token",
    "bearer",
    "oauth",
)
_SECRET_EXACT_KEYS = frozenset({"token", "key", "dek", "kek", "signature", "x-api-key"})
# Usage counters are named like tokens; they are measurements, not credentials.
_COUNTER_SUFFIXES = ("_count", "_counts", "_tokens", "_estimate", "_chars", "_bytes", "_ms")


def is_secret_key(key: str) -> bool:
    lowered = key.strip().lower().replace("-", "_")
    if lowered.endswith(_COUNTER_SUFFIXES):
        return False
    if lowered in _SECRET_EXACT_KEYS or lowered.replace("_", "-") in _SECRET_EXACT_KEYS:
        return True
    return any(fragment in lowered for fragment in _SECRET_KEY_FRAGMENTS)


def redact_text(text: str) -> str:
    for kind, pattern in _SECRET_VALUE_PATTERNS:
        text = pattern.sub(f"[REDACTED:{kind}]", text)
    return _SECRET_QUERY_PARAM.sub(r"\1[REDACTED]", text)


def redact(value: Any) -> Any:
    """Return a JSON-safe copy with credential-named fields and token shapes removed."""
    if isinstance(value, Mapping):
        out: dict[str, Any] = {}
        for raw_key, item in value.items():
            key = str(raw_key)
            # Flags and counters under a secret-sounding key are not credentials.
            if is_secret_key(key) and isinstance(item, (str, bytes, Mapping, list, tuple)) and item:
                out[key] = REDACTED
            else:
                out[key] = redact(item)
        return out
    if isinstance(value, (list, tuple, set, frozenset)):
        return [redact(item) for item in value]
    if isinstance(value, str):
        return redact_text(value)
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, bytes):
        return f"[bytes:{len(value)}]"
    return redact_text(str(value))


def capped_result(value: Any, cap_bytes: int = RESULT_BYTE_CAP) -> dict[str, Any]:
    """Redact, then keep at most ``cap_bytes`` of the JSON encoding of a tool result."""
    safe = redact(value)
    encoded = json.dumps(safe, ensure_ascii=False, separators=(",", ":"), default=str)
    raw = encoded.encode("utf-8")
    if len(raw) <= cap_bytes:
        return {"truncated": False, "bytes": len(raw), "cap_bytes": cap_bytes, "value": safe}
    return {
        "truncated": True,
        "bytes": len(raw),
        "cap_bytes": cap_bytes,
        "text": raw[:cap_bytes].decode("utf-8", errors="ignore"),
    }


# ---------------------------------------------------------------------------
# Hashing and estimates
# ---------------------------------------------------------------------------


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def canonical_hash(value: Any) -> str:
    encoded = json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return sha256_text(encoded)


def file_sha256(path: Path) -> str:
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def estimate_tokens(chars: int) -> int:
    return math.ceil(chars / CHARS_PER_TOKEN) if chars > 0 else 0


def text_record(text: str) -> dict[str, Any]:
    """Hash of the exact text plus the redacted text itself."""
    return {"sha256": sha256_text(text), "chars": len(text), "text": redact_text(text)}


def git_sha(cwd: Path) -> str:
    completed = subprocess.run(  # noqa: S603
        ["git", "rev-parse", "HEAD"],  # noqa: S607
        cwd=cwd,
        capture_output=True,
        text=True,
        check=False,
    )
    return completed.stdout.strip() or "unknown"


# ---------------------------------------------------------------------------
# Run directory
# ---------------------------------------------------------------------------


def _inside_repository(path: Path) -> bool:
    return any((parent / ".git").exists() for parent in (path, *path.parents))


def check_trace_root(root: Path, account_kind: AccountKind) -> Path:
    """Refuse roots that would commit or upload traces."""
    if account_kind not in ACCOUNT_KINDS:
        raise ValueError(f"unknown account kind {account_kind!r}")
    resolved = Path(root).expanduser().resolve()
    if _inside_repository(resolved):
        raise TraceLocationError(f"{resolved} is inside a git repository; traces stay outside")
    if account_kind == "founder":
        probe = f"{resolved}/"
        if any(marker in probe for marker in _SYNCED_PATH_MARKERS):
            raise TraceLocationError(f"{resolved} is a synced folder; founder traces stay local")
    return resolved


def _make_private_dir(path: Path) -> None:
    path.mkdir(mode=DIR_MODE, parents=True, exist_ok=True)
    os.chmod(path, DIR_MODE)


def _write_private_json(path: Path, payload: Any, *, exclusive: bool) -> None:
    flags = os.O_WRONLY | os.O_CREAT | (os.O_EXCL if exclusive else os.O_TRUNC)
    data = json.dumps(payload, indent=2, ensure_ascii=False, default=str) + "\n"
    if exclusive:
        fd = os.open(path, flags, FILE_MODE)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(data)
        return
    temp = path.with_name(f".{path.name}.{secrets.token_hex(4)}.tmp")
    fd = os.open(temp, flags | os.O_EXCL, FILE_MODE)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(data)
    os.replace(temp, path)


_SAFE_SEGMENT = re.compile(r"[^A-Za-z0-9._-]+")


def safe_segment(value: str) -> str:
    cleaned = _SAFE_SEGMENT.sub("_", value).strip("._") or "case"
    return cleaned[:120]


def new_run_id(sha: str, harness_hash: str, now: datetime | None = None) -> str:
    stamp = (now or datetime.now(UTC)).strftime("%Y%m%dT%H%M%SZ")
    return f"{stamp}-{sha[:10]}-{harness_hash[:8]}-{secrets.token_hex(2)}"


@dataclass(frozen=True)
class CaseSet:
    name: str
    path: str
    sha256: str
    split: Split
    cases: int


@dataclass(frozen=True)
class RunManifest:
    run_id: str
    git_sha: str
    model: str
    harness_config_hash: str
    harness_config: dict[str, Any]
    case_set: CaseSet
    account_kind: AccountKind
    created_at_utc: str
    eval: str
    reps: int
    result_byte_cap: int = RESULT_BYTE_CAP
    schema_version: str = TRACE_SCHEMA_VERSION
    retention: str = "local_only"
    extra: dict[str, Any] = field(default_factory=dict)


class TraceRun:
    """One run directory. Writes are exclusive per case/rep and private."""

    def __init__(self, path: Path, manifest: RunManifest) -> None:
        self.path = path
        self.manifest = manifest

    @property
    def run_id(self) -> str:
        return self.manifest.run_id

    def write_case(self, case_id: str, rep: int, record: Mapping[str, Any]) -> Path:
        case_dir = self.path / "cases" / safe_segment(case_id)
        _make_private_dir(case_dir)
        target = case_dir / f"{int(rep)}.json"
        payload = {
            "schema_version": TRACE_SCHEMA_VERSION,
            "run_id": self.run_id,
            "case_id": case_id,
            "rep": int(rep),
            "split": self.manifest.case_set.split,
            "account_kind": self.manifest.account_kind,
            **redact(dict(record)),
        }
        _write_private_json(target, payload, exclusive=True)
        return target

    def write_scores(self, scores: Mapping[str, Any]) -> Path:
        target = self.path / "scores.json"
        payload = {
            "schema_version": TRACE_SCHEMA_VERSION,
            "run_id": self.run_id,
            "split": self.manifest.case_set.split,
            "case_set_sha256": self.manifest.case_set.sha256,
            "harness_config_hash": self.manifest.harness_config_hash,
            "model": self.manifest.model,
            **redact(dict(scores)),
        }
        _write_private_json(target, payload, exclusive=False)
        return target


def runs_dir(root: Path, split: Split) -> Path:
    """Tuning runs live under ``runs``; held-out runs under ``heldout/runs``."""
    return root / "runs" if split == "tuning" else root / "heldout" / "runs"


def open_run(
    root: Path,
    *,
    model: str,
    harness_config: dict[str, Any],
    case_set: CaseSet,
    account_kind: AccountKind,
    eval_name: str,
    reps: int,
    sha: str,
    extra: dict[str, Any] | None = None,
    now: datetime | None = None,
) -> TraceRun:
    resolved = check_trace_root(root, account_kind)
    _make_private_dir(resolved)
    parent = runs_dir(resolved, case_set.split)
    _make_private_dir(parent)
    harness_hash = canonical_hash(harness_config)
    stamp = now or datetime.now(UTC)
    run_id = new_run_id(sha, harness_hash, stamp)
    path = parent / run_id
    path.mkdir(mode=DIR_MODE)
    os.chmod(path, DIR_MODE)
    _make_private_dir(path / "cases")
    manifest = RunManifest(
        run_id=run_id,
        git_sha=sha,
        model=model,
        harness_config_hash=harness_hash,
        harness_config=harness_config,
        case_set=case_set,
        account_kind=account_kind,
        created_at_utc=stamp.isoformat(),
        eval=eval_name,
        reps=reps,
        extra=dict(extra or {}),
    )
    _write_private_json(path / "manifest.json", redact(asdict(manifest)), exclusive=True)
    return TraceRun(path, manifest)


# ---------------------------------------------------------------------------
# Scores
# ---------------------------------------------------------------------------


def percentile(values: Sequence[float], q: float) -> float | None:
    """Linear-interpolated percentile (numpy's default); ``None`` for no values."""
    if not values:
        return None
    ordered = sorted(values)
    position = (len(ordered) - 1) * q / 100.0
    lower = math.floor(position)
    upper = math.ceil(position)
    if lower == upper:
        return float(ordered[lower])
    weight = position - lower
    return float(ordered[lower] * (1 - weight) + ordered[upper] * weight)


def _mean(values: Sequence[float]) -> float | None:
    return round(sum(values) / len(values), 1) if values else None


@dataclass(frozen=True)
class RepOutcome:
    """One graded rep of one case, for one arm. ``hit`` is None when unmeasured."""

    case_id: str
    rep: int
    hit: bool | None
    prompt_tokens_per_step: tuple[int, ...] = ()
    cached_tokens_per_step: tuple[int, ...] = ()
    first_token_ms: float | None = None
    total_ms: float | None = None
    error: str | None = None


def compute_scores(outcomes: Iterable[RepOutcome], *, cases_selected: int) -> dict[str, Any]:
    """Accuracy over every selected case; an unmeasured or errored case counts as a miss.

    ``mean_prompt_tokens`` is the mean prompt tokens per turn, summed over every model
    step of the turn (loading steps included): the context cost a candidate harness
    pays. First-token percentiles use the first model step of each turn.
    """
    rows = list(outcomes)
    by_case: dict[str, list[RepOutcome]] = {}
    for row in rows:
        by_case.setdefault(row.case_id, []).append(row)
    case_hits = sum(
        1
        for reps in by_case.values()
        if reps and all(rep.hit is True and rep.error is None for rep in reps)
    )
    rep_hits = sum(1 for row in rows if row.hit is True and row.error is None)
    errored = sorted({row.case_id for row in rows if row.error is not None or row.hit is None})
    per_turn = [sum(row.prompt_tokens_per_step) for row in rows if row.prompt_tokens_per_step]
    first_call = [row.prompt_tokens_per_step[0] for row in rows if row.prompt_tokens_per_step]
    cached = [sum(row.cached_tokens_per_step) for row in rows if row.cached_tokens_per_step]
    first_token = [row.first_token_ms for row in rows if row.first_token_ms is not None]
    totals = [row.total_ms for row in rows if row.total_ms is not None]
    return {
        "accuracy": round(case_hits / cases_selected, 4) if cases_selected else None,
        "case_hits": case_hits,
        "cases": cases_selected,
        "rep_accuracy": round(rep_hits / len(rows), 4) if rows else None,
        "rep_hits": rep_hits,
        "reps_graded": len(rows),
        "unmeasured_or_errored_cases": errored,
        "mean_prompt_tokens": _mean(per_turn),
        "mean_first_call_prompt_tokens": _mean(first_call),
        "mean_cached_tokens": _mean(cached),
        "prompt_token_samples": len(per_turn),
        "first_token_ms": {
            "p50": percentile(first_token, 50),
            "p90": percentile(first_token, 90),
            "n": len(first_token),
        },
        "total_ms": {
            "p50": percentile(totals, 50),
            "p90": percentile(totals, 90),
            "n": len(totals),
        },
        "method": {
            "accuracy": "case hits (every rep hit) over cases selected; errors count as misses",
            "mean_prompt_tokens": "provider prompt_token_count summed over model steps per turn",
            "percentiles": "linear interpolation; first_token_ms from the first model step",
        },
    }


def read_json(path: Path) -> dict[str, Any]:
    return cast(dict[str, Any], json.loads(Path(path).read_text(encoding="utf-8")))
