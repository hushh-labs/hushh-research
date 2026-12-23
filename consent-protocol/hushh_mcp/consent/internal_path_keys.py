"""Which stored keys are plumbing, and must never be offered as information.

The Memory route has filtered these since it was written -- `shouldSkipPkmMemoryKey`
in ``hushh-webapp/lib/pkm/pkm-memory-cards.ts`` -- and prunes whole subtrees so a
person browsing their own records never meets a schema version or a wizard
checkpoint. The consent catalogue applied nothing equivalent, in either language,
and so offered those same keys to anybody who asked for the person's information.

Measured 2026-09-11 against live UAT: asking for "finance information" about a
connected person returned 24 rows, roughly 5 of which were information about
anybody. A later capture of the same catalogue showed 50. The rest were
onboarding checkpoints and router telemetry.

Two near-misses, both worth remembering because both were nearly right:

* ``_STRUCTURAL_TOP_LEVEL_SCOPE_PATHS`` in ``scope_generator`` already knew
  ``domain_intent`` was structural. It only ever compared a DEPTH-1 segment, so
  ``financial.domain_intent`` was blocked while ``financial.profile.domain_intent.primary``
  walked straight through. Six of those reached one screen.
* ``_BLOCKED_EXTERNAL_PATH_PARTS`` in ``pkm_agent_lab_service`` runs at
  manifest-write time and holds ``created_at`` and ``updated_at`` -- which is why
  "Domain Intent Updated At" is absent from the capture and its three siblings
  are present. It has no ``selected_at``, ``anchor_at``, ``completed_at`` or
  ``skipped_at``.

The rules live in ``contracts/pkm/internal-path-keys.v1.json`` rather than here,
because the TypeScript predicate must agree with this one and two lists drift.
That is the same reason ``contracts/pkm/segment-humanization.v1.json`` exists.

This is deliberately a DENYLIST plus a shape test, not an allowlist. An allowlist
would be safer and is the wrong tool: the PKM's whole point is that a person's
records are open-ended, so anything unrecognised must be treated as theirs.
"""

from __future__ import annotations

import json
import re
from functools import lru_cache
from itertools import pairwise
from typing import Any, cast

from hushh_mcp.services.generated_contracts import generated_contract_path

# `Path(__file__).resolve().parents[3]` resolved to the repo root in a checkout
# but to `/` inside the deployed image (build context is `consent-protocol/`,
# so `/app` *is* that directory and nothing above it exists) -- see
# `generated_contracts.py` for the identical bug this same fix already covers.
_CONTRACT_PATH = generated_contract_path("pkm", "internal-path-keys.v1.json")

# Mirrors SECRET_KEY_PATTERN in pkm-memory-cards.ts. Kept in code rather than the
# contract because a regex in JSON is a regex nobody can read.
_SECRET_KEY_PATTERN = re.compile(
    r"(?:^|[_-])(secret|secrets|password|passphrase|token|api[_-]?key|private[_-]?key"
    r"|encryption[_-]?key|recovery[_-]?key|vault[_-]?key|credential|credentials"
    r"|authorization|mnemonic)(?:$|[_-])",
    re.IGNORECASE,
)

# The one `_id` that names a person rather than a record. The TypeScript
# predicate carves out exactly this, and the two must not disagree.
_PERSONAL_ID_KEYS = frozenset({"student_id"})


@lru_cache(maxsize=1)
def _contract() -> dict[str, Any]:
    with _CONTRACT_PATH.open("r", encoding="utf-8") as handle:
        return cast(dict[str, Any], json.load(handle))


@lru_cache(maxsize=1)
def _internal_keys() -> frozenset[str]:
    return frozenset(str(key).strip().lower() for key in _contract()["internal_keys"])


@lru_cache(maxsize=1)
def _internal_suffixes() -> tuple[str, ...]:
    return tuple(str(s).strip().lower() for s in _contract()["internal_key_suffixes"])


@lru_cache(maxsize=1)
def _internal_branches() -> frozenset[str]:
    return frozenset(str(b).strip().lower() for b in _contract()["internal_branches"])


def bookkeeping_top_level_keys() -> frozenset[str]:
    """Top-level keys every save rewrites (``updated_at``, ``domain_intent``, ...).

    The reserved-branch diff ignores them on both sides; the device reads the
    same two lists in ``hushh-webapp/lib/pkm/reserved-branches.ts``.
    """
    return _internal_keys() | _internal_branches()


def _normalize(segment: str) -> str:
    return str(segment or "").strip().lower()


_SECRET_WORDS = frozenset(
    {
        "authorization",
        "cipher",
        "credential",
        "mnemonic",
        "passphrase",
        "password",
        "secret",
        "token",
    }
)
_SECRET_KEY_QUALIFIERS = frozenset({"access", "api", "encryption", "private", "recovery", "vault"})


def is_secret_shaped_key(segment: str) -> bool:
    """True when one key or domain name reads as credential material.

    Word-based and plural-tolerant, unlike the anchored pattern above, which
    misses ``passwords`` and ``api_keys``. Used for DOMAIN names, which the
    path filter below never sees; it deliberately does not widen that filter.
    """
    normalized = _normalize(segment)
    if not normalized:
        return False
    if _SECRET_KEY_PATTERN.search(normalized):
        return True
    words = [word for word in re.split(r"[^a-z0-9]+", normalized) if word]
    singular = [word[:-1] if len(word) > 3 and word.endswith("s") else word for word in words]
    if any(word in _SECRET_WORDS for word in singular):
        return True
    if any(marker in normalized for marker in ("cipher", "token")):
        return True
    return any(
        left in _SECRET_KEY_QUALIFIERS and right == "key" for left, right in pairwise(singular)
    )


def is_internal_path_segment(segment: str) -> bool:
    """True when one path segment is plumbing rather than a person's record."""
    raw = str(segment or "").strip()
    # Checked on the RAW segment: normalisation strips underscores, so a
    # leading-underscore key would be unmasked by the very step meant to clean it.
    if raw.startswith("_"):
        return True

    normalized = _normalize(raw)
    if not normalized:
        return True
    if normalized in _internal_keys() or normalized in _internal_branches():
        return True
    if _SECRET_KEY_PATTERN.search(normalized):
        return True
    if normalized.endswith("_id") and normalized not in _PERSONAL_ID_KEYS:
        return True
    if "cipher" in normalized or "token" in normalized:
        return True
    return any(normalized.endswith(suffix) for suffix in _internal_suffixes())


def is_internal_manifest_path(path: str) -> bool:
    """True when ANY segment of a dotted path is plumbing.

    Any segment, at any depth. That is the whole correction: the filter this
    replaces looked only at the first segment, so nesting a structural key one
    level down was enough to publish it.
    """
    segments = [_normalize(segment) for segment in str(path or "").split(".")]
    collection_segments = set(_contract()["schema_collection_segments"])
    for index, segment in enumerate(segments):
        if segment in collection_segments:
            # These are manifest grammar, not arbitrary underscore-prefixed
            # keys. Preserve the grammar while still checking every child.
            if index == 0:
                return True
            if segment == "_entities" and (
                index == len(segments) - 1 or segments[index - 1] != "entities"
            ):
                return True
            continue
        if is_internal_path_segment(segment):
            return True
    return False
