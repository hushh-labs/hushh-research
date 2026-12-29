"""Stable SQL projection for the Connect directory's bounded candidate scan."""

from __future__ import annotations

import hashlib
import re
import time
import unicodedata
from collections.abc import Callable
from typing import Any

_NON_DIGITS_RE = re.compile(r"[^0-9]+")
_NON_ALNUM_RE = re.compile(r"[^a-z0-9]+")
_DIRECTORY_SEPARATOR_FOLD = str.maketrans("-'._/,", "      ")

SUGGESTED_DIRECTORY_CAP = 15
SEARCH_DIRECTORY_CAP = 20
TWO_CHAR_STRANGER_PREFIX_CAP = 5
DIRECTORY_ROTATION_BUCKET_SECONDS = 1800

DIRECTORY_VIEWER_SELF_EXCLUSION_SQL = """
NOT EXISTS (
  SELECT 1
  FROM actor_identity_cache viewer_identity
  WHERE viewer_identity.user_id = :owner_user_id
    AND (
      (
        viewer_identity.email_verified = TRUE
        AND identity.email_verified = TRUE
        AND NULLIF(LOWER(BTRIM(viewer_identity.email)), '') IS NOT NULL
        AND LOWER(BTRIM(viewer_identity.email)) = LOWER(BTRIM(identity.email))
      )
      OR (
        viewer_identity.phone_verified = TRUE
        AND identity.phone_verified = TRUE
        AND NULLIF(REGEXP_REPLACE(COALESCE(viewer_identity.phone_number, ''), '[^0-9]', '', 'g'), '') IS NOT NULL
        AND (
          REGEXP_REPLACE(COALESCE(viewer_identity.phone_number, ''), '[^0-9]', '', 'g')
            = REGEXP_REPLACE(COALESCE(identity.phone_number, ''), '[^0-9]', '', 'g')
          OR (
            LENGTH(REGEXP_REPLACE(COALESCE(viewer_identity.phone_number, ''), '[^0-9]', '', 'g')) >= 10
            AND LENGTH(REGEXP_REPLACE(COALESCE(identity.phone_number, ''), '[^0-9]', '', 'g')) >= 10
            AND RIGHT(REGEXP_REPLACE(COALESCE(viewer_identity.phone_number, ''), '[^0-9]', '', 'g'), 10)
              = RIGHT(REGEXP_REPLACE(COALESCE(identity.phone_number, ''), '[^0-9]', '', 'g'), 10)
          )
        )
      )
    )
)
"""


def normalize_identity_email(email: Any) -> str:
    """Normalize an email address for cross-UID person matching."""
    cleaned = str(email or "").strip().lower()
    if not cleaned or "@" not in cleaned:
        return ""
    local, _, domain = cleaned.partition("@")
    if not local or not domain:
        return ""
    return f"{local}@{domain}"


def normalize_identity_phone(phone: Any) -> str:
    """Normalize a phone number to digits (canonical last-10 national key when >=10 digits)."""
    digits = _NON_DIGITS_RE.sub("", str(phone or ""))
    if not digits:
        return ""
    if len(digits) >= 10:
        return digits[-10:]
    return digits


def compact_person_name(name: Any) -> str:
    """Compact alphanumeric name key that collapses spacing variants (e.g. Sharukhan / Sharu Khan)."""
    return _NON_ALNUM_RE.sub("", str(name or "").strip().lower())


def compact_search_alnum(value: Any) -> str:
    """Unicode-normalized alphanumeric key for query length gating and specificity."""
    normalized = unicodedata.normalize("NFKC", str(value or "").strip().lower())
    return "".join(ch for ch in normalized if ch.isalnum())


def is_exact_directory_name_or_word(display_name: Any, raw_query: Any) -> bool:
    """Return True when raw_query matches the full normalized name or an exact word token."""
    folded_name = " ".join(
        str(display_name or "").lower().translate(_DIRECTORY_SEPARATOR_FOLD).split()
    )
    folded_query = " ".join(
        str(raw_query or "").lower().translate(_DIRECTORY_SEPARATOR_FOLD).split()
    )
    if folded_name and folded_query:
        if folded_name == folded_query:
            return True
        query_tokens = folded_query.split()
        if len(query_tokens) == 1 and query_tokens[0] in folded_name.split():
            return True
    compact_q = compact_search_alnum(raw_query)
    if compact_q and compact_search_alnum(display_name) == compact_q:
        return True
    return False


def resolve_directory_rotation_seed(
    owner_user_id: str,
    rotation_seed: str | None = None,
    *,
    now_epoch: float | None = None,
) -> str:
    """Viewer-scoped rotating SHA-256 seed (30-minute UTC bucket unless overridden)."""
    bucket_or_seed = (
        str(rotation_seed)
        if rotation_seed is not None
        else str(
            int(
                (time.time() if now_epoch is None else now_epoch)
                // DIRECTORY_ROTATION_BUCKET_SECONDS
            )
        )
    )
    return hashlib.sha256(f"{owner_user_id}:{bucket_or_seed}".encode()).hexdigest()


def directory_candidate_rotation_digest(
    candidate_user_id: str, directory_rotation_seed: str
) -> str:
    """Exact Python mirror of PostgreSQL ``MD5(a.user_id || :directory_rotation_seed)``."""
    return hashlib.md5(
        f"{candidate_user_id}{directory_rotation_seed}".encode(),
        usedforsecurity=False,
    ).hexdigest()


def directory_query_specificity_score(display_name: Any, needle_alnum: str) -> float:
    """Coverage ratio len(needle) / max(len(compact_display_name), 1) for search ranking."""
    if not needle_alnum:
        return 0.0
    compact_name = compact_search_alnum(display_name)
    return len(needle_alnum) / max(len(compact_name), 1)


def _verified_email_of(entry: dict[str, Any]) -> str:
    if entry.get("emailVerified") is False or entry.get("email_verified") is False:
        return ""
    return normalize_identity_email(entry.get("email"))


def _verified_phone_of(entry: dict[str, Any]) -> str:
    if entry.get("_dedupe_phone_verified") is True:
        return normalize_identity_phone(entry.get("_dedupe_phone"))
    if entry.get("phoneVerified") is False or entry.get("phone_verified") is False:
        return ""
    raw = entry.get("_dedupe_phone") or entry.get("phoneNumber") or entry.get("phone_number")
    return normalize_identity_phone(raw)


def is_viewer_self_identity(
    entry: dict[str, Any],
    *,
    viewer_user_id: str = "",
    viewer_email: str | None = None,
    viewer_phone: str | None = None,
    viewer_display_name: str | None = None,
) -> bool:
    """Return True if a candidate row belongs to the viewer via UID, verified email/phone, or alt same-name identity."""
    uid = str(entry.get("userId") or entry.get("user_id") or "").strip()
    if viewer_user_id and uid and uid == viewer_user_id.strip():
        return True
    v_email = normalize_identity_email(viewer_email)
    c_email = _verified_email_of(entry)
    if v_email and c_email and c_email == v_email:
        return True
    v_phone = normalize_identity_phone(viewer_phone)
    c_phone = _verified_phone_of(entry)
    if v_phone and c_phone and c_phone == v_phone:
        return True
    v_name = compact_person_name(viewer_display_name)
    c_name = compact_person_name(entry.get("displayName") or entry.get("display_name"))
    if len(v_name) >= 5 and v_name == c_name:
        if v_phone and c_phone and v_phone != c_phone:
            return False
        if v_email and c_email and v_email != c_email:
            local_v = _NON_ALNUM_RE.sub("", v_email.split("@", 1)[0])
            local_c = _NON_ALNUM_RE.sub("", c_email.split("@", 1)[0])
            if local_v != local_c:
                return False
        return True
    return False


def _person_quality_score(entry: dict[str, Any]) -> tuple[int, int, int, int, int, int, int]:
    rel = entry.get("relationship")
    rel_status = rel.get("status") if isinstance(rel, dict) else rel
    is_connected = 1 if (rel_status == "connected" or entry.get("connectionId")) else 0
    is_ria = 1 if entry.get("isRia") else 0
    has_photo = 1 if entry.get("photoUrl") else 0
    display_name = str(entry.get("displayName") or "").strip()
    has_spaced_name = 1 if " " in display_name else 0
    name_len = len(display_name)
    has_verified = (
        1 if (entry.get("emailVerified") is True or entry.get("phoneVerified") is True) else 0
    )
    has_ref = 1 if entry.get("publicPersonRef") else 0
    return (is_connected, is_ria, has_photo, has_spaced_name, has_verified, has_ref, name_len)


def _same_person(a: dict[str, Any], b: dict[str, Any]) -> bool:
    uid_a = str(a.get("userId") or a.get("user_id") or "").strip()
    uid_b = str(b.get("userId") or b.get("user_id") or "").strip()
    if uid_a and uid_b and uid_a == uid_b:
        return True
    ref_a = str(a.get("publicPersonRef") or "").strip()
    ref_b = str(b.get("publicPersonRef") or "").strip()
    if ref_a and ref_b and ref_a == ref_b:
        return True

    email_a = _verified_email_of(a)
    email_b = _verified_email_of(b)
    if email_a and email_b and email_a == email_b:
        return True

    phone_a = _verified_phone_of(a)
    phone_b = _verified_phone_of(b)
    if phone_a and phone_b and phone_a == phone_b:
        return True

    name_a = compact_person_name(a.get("displayName"))
    name_b = compact_person_name(b.get("displayName"))
    if len(name_a) >= 5 and name_a == name_b:
        # Avoid collapsing two distinct people who happen to share a name
        # when both carry distinct verified phone numbers or distinct verified
        # email identities with different local parts.
        if phone_a and phone_b and phone_a != phone_b:
            return False
        if email_a and email_b and email_a != email_b:
            local_a = _NON_ALNUM_RE.sub("", email_a.split("@", 1)[0])
            local_b = _NON_ALNUM_RE.sub("", email_b.split("@", 1)[0])
            if local_a != local_b:
                return False
        return True
    return False


def dedupe_person_entries(
    items: list[dict[str, Any]],
    *,
    viewer_user_id: str = "",
    viewer_email: str | None = None,
    viewer_phone: str | None = None,
    viewer_display_name: str | None = None,
) -> list[dict[str, Any]]:
    """Exclude viewer self-identities and collapse multi-UID duplicates per person."""
    groups: list[dict[str, Any]] = []
    for raw in items:
        if not isinstance(raw, dict):
            continue
        if is_viewer_self_identity(
            raw,
            viewer_user_id=viewer_user_id,
            viewer_email=viewer_email,
            viewer_phone=viewer_phone,
            viewer_display_name=viewer_display_name,
        ):
            continue
        merged = False
        for idx, existing in enumerate(groups):
            if _same_person(existing, raw):
                if _person_quality_score(raw) > _person_quality_score(existing):
                    groups[idx] = raw
                merged = True
                break
        if not merged:
            groups.append(raw)
    return [{k: v for k, v in row.items() if not k.startswith("_dedupe_")} for row in groups]


DIRECTORY_PROFILE_ELIGIBILITY_SQL = """
profile.public_profile_status = 'active'
AND NOT EXISTS (SELECT 1 FROM connection_requests blocked
  WHERE blocked.status = 'rejected' AND blocked.metadata ->> 'blocked_by' IS NOT NULL
    AND ((blocked.requester_user_id = :owner_user_id AND blocked.addressee_user_id = profile.user_id)
      OR (blocked.addressee_user_id = :owner_user_id AND blocked.requester_user_id = profile.user_id)))
AND (
  profile.directory_listed = TRUE
  OR (profile.directory_listed IS NULL AND EXISTS (
    SELECT 1 FROM vault_keys vault WHERE vault.user_id = profile.user_id
      AND vault.vault_status = 'active' AND vault.environment_enrolled_at IS NOT NULL))
  OR EXISTS (SELECT 1 FROM connections related WHERE related.status = 'active'
    AND ((related.user_a_id = :owner_user_id AND related.user_b_id = profile.user_id)
      OR (related.user_b_id = :owner_user_id AND related.user_a_id = profile.user_id)))
  OR EXISTS (SELECT 1 FROM connection_requests pending WHERE pending.status = 'pending'
    AND ((pending.requester_user_id = :owner_user_id AND pending.addressee_user_id = profile.user_id)
      OR (pending.addressee_user_id = :owner_user_id AND pending.requester_user_id = profile.user_id)))
  OR EXISTS (SELECT 1 FROM trusted_connections edge WHERE edge.status = 'active'
    AND ((edge.owner_user_id = :owner_user_id AND edge.trusted_user_id = profile.user_id)
      OR (edge.trusted_user_id = :owner_user_id AND edge.owner_user_id = profile.user_id)))
)
"""

DIRECTORY_CANDIDATE_SQL = """
            SELECT
              a.user_id, a.display_name, a.email, a.phone_number, a.phone_verified,
              a.contact_listed,
              a.public_person_ref, a.photo_url, a.role_label,
              k.key_id, k.public_key_jwk, k.algorithm, k.created_at AS key_created_at,
              a.has_direct_relationship, a.social_mutual_count
            FROM (
              SELECT
                profile.user_id, profile.public_person_ref, profile.role_label,
                COALESCE(
                  {usable_identity},
                  {usable_marketplace},
                  {usable_ria},
                  ''
                ) AS display_name,
                identity.email, COALESCE(identity.email_verified, FALSE) AS email_verified,
                CASE WHEN identity.phone_verified = TRUE
                  THEN identity.phone_number ELSE NULL END AS phone_number,
                COALESCE(identity.phone_verified, FALSE) AS phone_verified,
                COALESCE(
                  NULLIF(BTRIM(identity.custom_photo_url), ''),
                  NULLIF(BTRIM(identity.photo_url), '')
                ) AS photo_url,
                (
                  EXISTS (
                    SELECT 1
                    FROM connections social_conn
                    WHERE social_conn.status = 'active'
                      AND (
                        (social_conn.user_a_id = :owner_user_id AND social_conn.user_b_id = profile.user_id)
                        OR (social_conn.user_b_id = :owner_user_id AND social_conn.user_a_id = profile.user_id)
                      )
                  )
                  OR EXISTS (
                    SELECT 1
                    FROM connection_requests social_pending
                    WHERE social_pending.status = 'pending'
                      AND (
                        (social_pending.requester_user_id = :owner_user_id AND social_pending.addressee_user_id = profile.user_id)
                        OR (social_pending.addressee_user_id = :owner_user_id AND social_pending.requester_user_id = profile.user_id)
                      )
                  )
                  OR EXISTS (
                    SELECT 1
                    FROM trusted_connections social_edge
                    WHERE social_edge.status = 'active'
                      AND (
                        (social_edge.owner_user_id = :owner_user_id AND social_edge.trusted_user_id = profile.user_id)
                        OR (social_edge.trusted_user_id = :owner_user_id AND social_edge.owner_user_id = profile.user_id)
                      )
                  )
                ) AS has_direct_relationship,
                COALESCE(social_mutuals.mutual_count, 0) AS social_mutual_count,
                -- Whether an email or phone fragment may find this person. A
                -- name is public in the directory; an email or phone is not, so
                -- an explicit opt-out keeps a person out of contact lookups for
                -- strangers. Someone the viewer is already connected to or
                -- trusts stays findable.
                (
                  EXISTS (
                    SELECT 1
                    FROM trusted_connections tc
                    WHERE tc.status = 'active'
                      AND tc.owner_user_id = :owner_user_id
                      AND tc.trusted_user_id = profile.user_id
                  )
                  OR EXISTS (
                    SELECT 1
                    FROM connections known
                    WHERE known.status = 'active'
                      AND (
                        (known.user_a_id = :owner_user_id AND known.user_b_id = profile.user_id)
                        OR (known.user_b_id = :owner_user_id AND known.user_a_id = profile.user_id)
                      )
                  )
                  OR (
                    marketplace.is_discoverable IS DISTINCT FROM FALSE
                    AND (
                      (
                        COALESCE(profile.contact_sync_consent_rule_version, 0) = 0
                        AND profile.contact_sync_consent_enabled_at IS NULL
                        AND profile.contact_sync_consent_contract_version IS NULL
                      )
                      OR (
                        profile.contact_discoverable = TRUE
                        AND profile.contact_sync_consent_enabled_at IS NOT NULL
                        AND profile.contact_sync_consent_rule_version > 0
                        AND profile.contact_sync_consent_contract_version = :contact_sync_contract_version
                      )
                    )
                  )
                ) AS contact_listed
              FROM actor_profiles profile
              LEFT JOIN actor_identity_cache identity
                ON identity.user_id = profile.user_id
              LEFT JOIN marketplace_public_profiles marketplace
                ON marketplace.user_id = profile.user_id
              LEFT JOIN ria_profiles ria ON ria.user_id = profile.user_id
              LEFT JOIN (
                SELECT
                  shared_edges.candidate_id,
                  COUNT(DISTINCT shared_edges.peer_id) AS mutual_count
                FROM (
                  SELECT
                    vp.peer_id,
                    CASE
                      WHEN peer_conn.user_a_id = vp.peer_id THEN peer_conn.user_b_id
                      ELSE peer_conn.user_a_id
                    END AS candidate_id
                  FROM (
                    SELECT
                      CASE
                        WHEN viewer_conn.user_a_id = :owner_user_id THEN viewer_conn.user_b_id
                        ELSE viewer_conn.user_a_id
                      END AS peer_id
                    FROM connections viewer_conn
                    WHERE viewer_conn.status = 'active'
                      AND (
                        viewer_conn.user_a_id = :owner_user_id
                        OR viewer_conn.user_b_id = :owner_user_id
                      )
                  ) vp
                  JOIN connections peer_conn
                    ON peer_conn.status = 'active'
                   AND (
                     peer_conn.user_a_id = vp.peer_id
                     OR peer_conn.user_b_id = vp.peer_id
                   )
                ) shared_edges
                WHERE shared_edges.peer_id <> :owner_user_id
                  AND shared_edges.candidate_id <> :owner_user_id
                  AND shared_edges.candidate_id <> shared_edges.peer_id
                  AND NOT EXISTS (
                    SELECT 1
                    FROM connection_requests social_blocked
                    WHERE social_blocked.status = 'rejected'
                      AND social_blocked.metadata ->> 'blocked_by' IS NOT NULL
                      AND social_blocked.requester_user_id = ANY(
                        ARRAY[:owner_user_id, shared_edges.peer_id, shared_edges.candidate_id]
                      )
                      AND social_blocked.addressee_user_id = ANY(
                        ARRAY[:owner_user_id, shared_edges.peer_id, shared_edges.candidate_id]
                      )
                  )
                GROUP BY shared_edges.candidate_id
              ) social_mutuals ON social_mutuals.candidate_id = profile.user_id
              WHERE profile.user_id <> :owner_user_id
                AND ({viewer_self_exclusion})
                AND ({mutual_filter_clause})
                AND ({profile_eligibility})
                AND (:candidate_user_id IS NULL OR profile.user_id = :candidate_user_id)
                AND (CAST(:candidate_user_ids AS TEXT[]) IS NULL
                     OR profile.user_id = ANY(CAST(:candidate_user_ids AS TEXT[])))
            ) a
            LEFT JOIN LATERAL (
              SELECT key_id, public_key_jwk, algorithm, created_at
              FROM one_location_recipient_keys
              WHERE user_id = a.user_id
                AND status = 'active'
              ORDER BY created_at DESC
              LIMIT 1
            ) k ON TRUE
            WHERE {verified_email_clause} (
              (:missing_names_only = TRUE AND a.display_name = '')
              OR (:missing_names_only = FALSE AND a.display_name <> '' AND a.contact_listed AND (
                LOWER(BTRIM(a.email)) LIKE :email_contains ESCAPE '!'
                OR (a.phone_verified = TRUE
                    AND (
                      REGEXP_REPLACE(a.phone_number, '[^0-9]', '', 'g') LIKE :phone_contains
                      OR REGEXP_REPLACE(a.phone_number, '[^0-9]', '', 'g')
                           LIKE ANY(CAST(:phone_alternates AS TEXT[]))
                    ))
              ))
              OR (:missing_names_only = FALSE AND a.display_name <> '' AND :name_search = TRUE AND (
                :query = ''
                OR ({name_match_sql})
              )))
              AND (
                :audience = 'all'
                OR (
                  :audience = 'ria'
                ) = EXISTS (
                  SELECT 1
                  FROM ria_profiles rp_audience
                  WHERE rp_audience.user_id = a.user_id
                    AND rp_audience.verification_status
                          IN ('active', 'verified', 'finra_verified')
                )
              )
              {social_filter_sql}
            ORDER BY
              {priority_order_sql}
              CASE
                WHEN :name_search = FALSE THEN 4
                WHEN :query = '' THEN 0
                {name_rank_sql}
                ELSE 4
              END,
              {post_tier_order_sql}
              {secondary_order_sql},
              a.user_id
            LIMIT :fetch_limit OFFSET :offset
"""


def build_directory_candidate_statement(
    *,
    usable_name: Callable[[str], str],
    separator_sql: str,
    all_tokens_match_sql: str,
    verified_email_clause: str,
    mutual_filter_clause: str,
    typed_name_sql: str | None = None,
    secondary_order_sql: str = "LOWER(COALESCE(NULLIF(BTRIM(a.display_name), ''), a.phone_number, a.user_id))",
    priority_order_sql: str = "",
    post_tier_order_sql: str = "",
    social_filter_sql: str = "",
) -> str:
    """Fill only internal static SQL fragments; caller binds every value."""
    if typed_name_sql is None:
        name_match_sql = f"""
            {separator_sql} = :exact_name
            OR {separator_sql} LIKE :name_prefix ESCAPE '!'
            OR {separator_sql} LIKE :word_prefix ESCAPE '!'
            OR (:query <> '' AND {all_tokens_match_sql})
        """
        name_rank_sql = f"""
            WHEN {separator_sql} = :exact_name THEN 0
            WHEN {separator_sql} LIKE :name_prefix ESCAPE '!' THEN 1
            WHEN {separator_sql} LIKE :word_prefix ESCAPE '!' THEN 2
            WHEN :query <> '' AND {all_tokens_match_sql} THEN 2
        """
    else:
        match_position = f"STRPOS({typed_name_sql}, :query)"
        name_match_sql = f"{match_position} > 0"
        name_rank_sql = f"""
            WHEN {typed_name_sql} = :query THEN 0
            WHEN {match_position} = 1 THEN 1
            WHEN {match_position} > 0 THEN 2
        """
    return DIRECTORY_CANDIDATE_SQL.format(
        usable_identity=usable_name("identity.display_name"),
        usable_marketplace=usable_name("marketplace.display_name"),
        usable_ria=usable_name("ria.display_name"),
        name_match_sql=name_match_sql,
        name_rank_sql=name_rank_sql,
        verified_email_clause=verified_email_clause,
        mutual_filter_clause=mutual_filter_clause,
        viewer_self_exclusion=DIRECTORY_VIEWER_SELF_EXCLUSION_SQL,
        profile_eligibility=DIRECTORY_PROFILE_ELIGIBILITY_SQL,
        secondary_order_sql=secondary_order_sql,
        priority_order_sql=priority_order_sql,
        post_tier_order_sql=post_tier_order_sql,
        social_filter_sql=social_filter_sql,
    )  # nosec B608 # All substitutions are internal static SQL fragments.
