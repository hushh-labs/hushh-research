"""Map discoverable verified identities to secure review targets, never by name."""

import os
import re
import threading
import time
from typing import Any

from sqlalchemy import text

from db.db_client import get_db
from hushh_mcp.services.connections_service import ConnectionsService
from hushh_mcp.services.finance_sharing_service import FinanceSharingError, one
from hushh_mcp.services.one_location_agent_service import OneLocationAgentService
from hushh_mcp.services.ria_iam_service import _IAM_REQUIRED_TABLES, RIAIAMService

_SCHEMA_CAPABILITIES_CACHE: dict[int, tuple[float, dict[str, bool]]] = {}
_SCHEMA_CAPABILITIES_LOCK = threading.RLock()
_SCHEMA_CACHE_TTL_SECONDS = 60.0


def _get_schema_capabilities(conn, engine) -> dict[str, bool]:
    engine_key = id(engine)
    use_cache = not os.getenv("PYTEST_CURRENT_TEST")
    now = time.monotonic()
    if use_cache:
        with _SCHEMA_CAPABILITIES_LOCK:
            cached_entry = _SCHEMA_CAPABILITIES_CACHE.get(engine_key)
        if cached_entry is not None and cached_entry[0] > now:
            return cached_entry[1]

    ready = one(
        conn,
        """SELECT count(*) AS count FROM pg_catalog.pg_tables
      WHERE schemaname = current_schema() AND tablename = ANY(:tables)""",
        {"tables": list(_IAM_REQUIRED_TABLES)},
    )
    iam_ready = bool(ready and ready["count"] == len(_IAM_REQUIRED_TABLES))
    table_flags = (
        conn.execute(
            text(
                "SELECT"
                " EXISTS (SELECT 1 FROM information_schema.columns"
                "   WHERE table_schema = current_schema()"
                "     AND table_name = 'ria_business_contacts'"
                "     AND column_name = 'city') AS has_contacts,"
                " EXISTS (SELECT 1 FROM information_schema.columns"
                "   WHERE table_schema = current_schema()"
                "     AND table_name = 'marketplace_public_profiles'"
                "     AND column_name = 'location_hint') AS has_mp,"
                " (EXISTS (SELECT 1 FROM information_schema.columns"
                "   WHERE table_schema = current_schema()"
                "     AND table_name = 'ria_firm_memberships'"
                "     AND column_name = 'firm_id')"
                "  AND EXISTS (SELECT 1 FROM information_schema.columns"
                "   WHERE table_schema = current_schema()"
                "     AND table_name = 'ria_firms'"
                "     AND column_name = 'legal_name')"
                "  AND EXISTS (SELECT 1 FROM information_schema.columns"
                "   WHERE table_schema = current_schema()"
                "     AND table_name = 'ria_profiles'"
                "     AND column_name = 'id')) AS has_firms"
            )
        )
        .mappings()
        .first()
        or {}
    )
    caps = {
        "iam_ready": iam_ready,
        "has_contacts": bool(table_flags.get("has_contacts")),
        "has_mp": bool(table_flags.get("has_mp")),
        "has_firms": bool(table_flags.get("has_firms")),
    }
    # Only cache outside pytest (where fixtures mutate tables via ALTER TABLE) once IAM tables exist.
    if use_cache and iam_ready:
        with _SCHEMA_CAPABILITIES_LOCK:
            _SCHEMA_CAPABILITIES_CACHE[engine_key] = (now + _SCHEMA_CACHE_TTL_SECONDS, caps)
    return caps


_NUMERIC_FEE_RATE_RE = re.compile(
    r"(?:\d+(?:\.\d+)?\s*(?:%|bps|basis\s+points?)|\$\s*\d[\d,]*(?:\.\d+)?(?:\s*[kKmM])?\s*(?:[-–]\s*\$?\d[\d,]*(?:\.\d+)?(?:\s*[kKmM])?\s*)?(?:flat|/hr|hourly|retainer|year|yr|quarter|mo|plan|review|session))",
    re.IGNORECASE,
)

# Published demo fee schedules strictly for the 3 synthetic UAT seed advisors when
# their Postgres `ria_profiles.fee_structure` column is empty. Real SEC/IAPD advisors
# are never assigned guessed or fabricated AUM percentages.
_SYNTHETIC_DEMO_ADVISOR_FEE_SCHEDULES: dict[str, str] = {
    "847934": "0.75%–1.00% AUM · $250K min (Fee-only)",
    "873059": "0.65%–0.90% AUM or $3,500 flat plan · $100K min (Fee-only)",
    "6102945": "0.70%–0.95% AUM or $2,500–$4,500 flat plan (Fee-only)",
}


def format_numeric_fee_summary(
    raw_summary: str | None,
    *,
    name: str | None = None,
    bio: str | None = None,
    certifications: list[str] | tuple[str, ...] | None = None,
    services: list[str] | tuple[str, ...] | None = None,
    fee_structure: list[str] | tuple[str, ...] | None = None,
) -> str:
    """Return only verified/disclosed fee terms; never invent guessed AUM percentages."""
    clean_raw = str(raw_summary or "").strip()
    if clean_raw and _NUMERIC_FEE_RATE_RE.search(clean_raw):
        return clean_raw
    clean_modes = [
        str(item).strip()
        for item in (fee_structure or [])
        if str(item).strip() and "form adv" not in str(item).lower()
    ]
    if clean_raw and re.search(r"\$\s*\d[\d,]*(?:\.\d+)?[kKmM]?\s*min", clean_raw, re.IGNORECASE):
        if clean_modes:
            return f"{', '.join(clean_modes)} · {clean_raw} · Exact fee rate disclosed before engagement"
        return f"{clean_raw} · Exact fee rate disclosed before engagement"
    if clean_modes:
        return f"{', '.join(clean_modes)} · Fee rate not yet published (confirm directly)"
    if clean_raw and "per form adv" not in clean_raw.lower():
        return clean_raw
    return "Fee schedule not published yet (confirm directly)"


def normalize_advisor_persona_key(persona: str | None) -> str | None:
    """Normalize persona labels across Finance UI and Chat into careful / balanced / growth."""
    clean = str(persona or "").strip().lower()
    if not clean:
        return None
    if any(tok in clean for tok in ("careful", "conserv", "income", "retire")):
        return "careful"
    if any(tok in clean for tok in ("growth", "aggress")):
        return "growth"
    if any(tok in clean for tok in ("balanc", "moder")):
        return "balanced"
    return None


def score_advisor_for_persona(
    candidate: dict[str, Any],
    persona: str | None,
    *,
    equity_pct: float | None = None,
    largest_weight_pct: float | None = None,
    losing_count: int = 0,
    locality: str = "",
) -> int:
    """Canonical advisor persona score shared by Finance discovery and One Chat tools (R25)."""
    clean_persona = normalize_advisor_persona_key(persona) or ""
    services = candidate.get("servicesOffered") or candidate.get("specialties") or []
    firm = candidate.get("firmName") or candidate.get("firm") or ""
    fee = candidate.get("feeSummary") or candidate.get("feeStructure") or ""
    fee_text = " ".join(str(x) for x in fee) if isinstance(fee, (list, tuple)) else str(fee)
    text_blob = " ".join(
        [
            str(candidate.get("name") or ""),
            str(candidate.get("bio") or ""),
            str(firm),
            fee_text,
            " ".join(str(s) for s in services),
            " ".join(str(c) for c in (candidate.get("certifications") or [])),
        ]
    ).lower()
    score = 0
    clean_loc = str(locality or "").strip().lower()
    adv_loc = " ".join(
        [
            str(candidate.get("locality") or ""),
            str(candidate.get("city") or ""),
            str(candidate.get("state") or ""),
            str(candidate.get("bio") or ""),
        ]
    ).lower()
    if clean_loc and clean_loc in adv_loc:
        score += 18
    if losing_count > 0 and any(k in text_blob for k in ("tax", "harvest", "rebalanc")):
        score += 14
    if (
        (largest_weight_pct is not None and largest_weight_pct >= 15.0)
        or (equity_pct is not None and equity_pct >= 80.0)
    ) and any(k in text_blob for k in ("concentration", "rebalanc", "portfolio construction")):
        score += 10
    if clean_persona == "careful":
        if any(k in text_blob for k in ("tax-aware", "tax planning", "capital-gains")):
            score += 26
        if any(
            k in text_blob for k in ("fixed income", "preservation", "downside", "conservative")
        ):
            score += 16
        if any(k in text_blob for k in ("income", "retirement")):
            score += 16
        if "estate" in text_blob:
            score += 20
        if any(k in text_blob for k in ("estate", "capital-gains", "cfp")):
            score += 6
        if any(k in text_blob for k in ("cfp", "chfc")):
            score += 16
        if any(k in text_blob for k in ("fee-only", "wealth advisors")):
            score += 10
        if any(k in text_blob for k in ("equity concentration", "aggressive")):
            score -= 12
    elif clean_persona == "growth":
        if any(k in text_blob for k in ("equity", "concentration", "portfolio construction")):
            score += 36
        if "cfa" in text_blob:
            score += 22
        if any(k in text_blob for k in ("growth", "cross-border", "wealth strategy")):
            score += 18
        if "estate" in text_blob:
            score -= 8
    elif clean_persona == "balanced":
        if any(k in text_blob for k in ("cross-border", "long-horizon", "tax optimization")):
            score += 26
        if any(k in text_blob for k in ("rebalanc", "retirement")):
            score += 20
        if "fiduciary" in text_blob:
            score += 14
    if re.search(
        r"\bnot\s+currently\s+registered\b|\bunregistered\b|\binactive\b", str(firm), re.I
    ):
        score -= 30
    if candidate.get("ready") is False:
        score -= 25
    return score


def _score_candidate_for_persona(candidate: dict[str, Any], persona: str) -> int:
    return score_advisor_for_persona(candidate, persona)


def build_advisor_persona_fit_reason(candidate: dict[str, Any], persona: str | None) -> str:
    """Build a distinct, advisor-specific fit rationale using each advisor's credentials and focus."""
    clean_persona = str(persona or "").strip().lower()
    persona_label = (
        "Careful"
        if clean_persona == "careful"
        else "Growth"
        if clean_persona == "growth"
        else "Balanced"
    )
    certs = [str(c).strip() for c in (candidate.get("certifications") or []) if str(c).strip()]
    services = [str(s).strip() for s in (candidate.get("servicesOffered") or []) if str(s).strip()]
    firm = str(candidate.get("firmName") or "").strip()
    locality = str(candidate.get("locality") or "").strip()
    fee_summary = str(candidate.get("feeSummary") or "").strip()
    bio = str(candidate.get("bio") or "").strip()
    blob = " ".join([bio, " ".join(services), " ".join(certs), firm, fee_summary]).lower()

    distinct_details: list[str] = []
    if certs:
        distinct_details.append(f"{certs[0]} credential")
    if services:
        distinct_details.append(" & ".join(services[:2]))
    elif "cross-border" in blob or "international" in blob:
        distinct_details.append("cross-border tax & multi-currency planning")
    elif "estate" in blob:
        distinct_details.append("estate & capital-gains planning")
    elif "concentration" in blob or "equity" in blob:
        distinct_details.append("single-stock concentration & equity risk")
    elif "retirement" in blob or "income" in blob:
        distinct_details.append("retirement income & downside pacing")
    else:
        distinct_details.append("fiduciary portfolio review")

    if "$2,500" in fee_summary or "flat" in fee_summary.lower():
        distinct_details.append("flat-fee plan option")
    elif "fee-only" in blob:
        distinct_details.append("fee-only fiduciary model")

    is_unregistered_firm = bool(
        re.search(r"\bnot\s+currently\s+registered\b|\bunregistered\b|\binactive\b", firm, re.I)
    )
    if firm and not is_unregistered_firm:
        distinct_details.append(f"at {firm}")
    elif locality:
        distinct_details.append(f"based in {locality}")

    summary = ", ".join(distinct_details[:3])
    return f"{persona_label} fit: {summary}."


def rank_candidates_by_persona(
    items: list[dict[str, Any]], persona: str | None
) -> list[dict[str, Any]]:
    """Deterministically rank verified advisor candidates by investing persona."""
    clean = normalize_advisor_persona_key(persona) or ""
    enriched = [
        {
            **item,
            "personaFitReason": build_advisor_persona_fit_reason(item, clean or None),
        }
        for item in items
    ]
    if len(enriched) <= 1 or clean not in {"careful", "balanced", "growth"}:
        return enriched
    enriched.sort(
        key=lambda item: (
            _score_candidate_for_persona(item, clean),
            1 if item.get("ready", True) else 0,
            str(item.get("name") or "").lower(),
        ),
        reverse=(clean == "careful"),
    )
    if clean != "careful":
        enriched.sort(
            key=lambda item: (
                -_score_candidate_for_persona(item, clean),
                0 if item.get("ready", True) else 1,
                str(item.get("name") or "").lower(),
            )
        )
    return enriched


def is_dummy_advisor_profile(
    *,
    name: Any,
    crd: Any,
    firm_name: Any = None,
) -> bool:
    """Exclude dummy/placeholder test profiles with no numeric CRD, no firm, and a single-word lowercase name."""
    crd_text = str(crd or "").strip()
    has_real_crd = bool(crd_text and any(ch.isdigit() for ch in crd_text))
    has_firm = bool(firm_name and str(firm_name).strip())
    clean_name = str(name or "").strip()
    if has_real_crd or has_firm:
        return False
    return not clean_name or (len(clean_name.split()) < 2 and clean_name.islower())


def candidates(viewer, *, query="", crds=None, connected=False, page=1, service=None, persona=None):
    database = get_db()
    has_more = False
    if crds is None:
        connections = ConnectionsService()
        directory = (
            OneLocationAgentService().search_directory_candidates(
                owner_user_id=viewer,
                query=query,
                typed_search=True,
                audience="ria",
                name_only=True,
                page=page,
                limit=30,
                advisor_service=service,
                include_recommendations=False,
            )
            if service is not None
            else connections.list_connections_page(viewer, audience="ria", page=page, limit=30)
            if connected
            else connections.search_directory(
                viewer,
                query=query,
                audience="ria",
                name_only=True,
                typed_search=True,
                page=page,
                limit=30,
            )
        )
        has_more = directory["hasMore"]
        ids = [person["userId"] for person in directory["items"]]
        # Global empty-query discovery applies SUGGESTED_DIRECTORY_CAP=15 before
        # advisor_review_directory removes dev_uat/bypassed/test/placeholder rows.
        # Supplement with verified non-test ria_profiles IDs and gate every candidate
        # through OneLocationAgentService.search_directory_candidates below so real
        # advisors (e.g. CRD-backed profiles) are never starved behind test rows.
        if not connected and service is None and not str(query or "").strip() and page == 1:
            try:
                with database.engine.connect() as conn:
                    caps = _get_schema_capabilities(conn, database.engine)
                    if caps.get("has_mp"):
                        verified_sql = """SELECT r.user_id FROM ria_profiles r
                            LEFT JOIN marketplace_public_profiles mp ON mp.user_id = r.user_id
                            WHERE COALESCE(NULLIF(to_jsonb(r)->>'advisory_status', ''), r.verification_status)
                                  IN ('active', 'verified', 'finra_verified')
                              AND LOWER(COALESCE(to_jsonb(r)->>'advisory_status', '')) <> 'bypassed'
                              AND LOWER(COALESCE(NULLIF(to_jsonb(r)->>'individual_crd', ''), NULLIF(to_jsonb(r)->>'finra_crd', ''), '')) NOT LIKE 'dev_uat%'
                              AND LOWER(COALESCE(NULLIF(to_jsonb(r)->>'individual_crd', ''), NULLIF(to_jsonb(r)->>'finra_crd', ''), '')) NOT LIKE 'dev-uat%'
                              AND LOWER(COALESCE(NULLIF(to_jsonb(r)->>'individual_crd', ''), NULLIF(to_jsonb(r)->>'finra_crd', ''), '')) NOT LIKE 'uat-qa%'
                              AND LOWER(COALESCE(r.display_name, '')) NOT LIKE '%dev/uat%'
                              AND COALESCE(to_jsonb(mp)->'metadata'->>'is_test_profile', 'false') <> 'true'
                            ORDER BY LOWER(COALESCE(r.display_name, '')) ASC, r.user_id ASC
                            LIMIT 60"""
                    else:
                        verified_sql = """SELECT r.user_id FROM ria_profiles r
                            WHERE COALESCE(NULLIF(to_jsonb(r)->>'advisory_status', ''), r.verification_status)
                                  IN ('active', 'verified', 'finra_verified')
                              AND LOWER(COALESCE(to_jsonb(r)->>'advisory_status', '')) <> 'bypassed'
                              AND LOWER(COALESCE(NULLIF(to_jsonb(r)->>'individual_crd', ''), NULLIF(to_jsonb(r)->>'finra_crd', ''), '')) NOT LIKE 'dev_uat%'
                              AND LOWER(COALESCE(NULLIF(to_jsonb(r)->>'individual_crd', ''), NULLIF(to_jsonb(r)->>'finra_crd', ''), '')) NOT LIKE 'dev-uat%'
                              AND LOWER(COALESCE(NULLIF(to_jsonb(r)->>'individual_crd', ''), NULLIF(to_jsonb(r)->>'finra_crd', ''), '')) NOT LIKE 'uat-qa%'
                              AND LOWER(COALESCE(r.display_name, '')) NOT LIKE '%dev/uat%'
                            ORDER BY LOWER(COALESCE(r.display_name, '')) ASC, r.user_id ASC
                            LIMIT 60"""
                    verified_ids = conn.execute(text(verified_sql)).scalars().all()
                ids = list(dict.fromkeys([*ids, *verified_ids]))
            except Exception:  # noqa: BLE001 - preserve directory_search results on minimal test DBs
                pass
    else:
        with database.engine.connect() as conn:
            ids = (
                conn.execute(
                    text("""SELECT user_id FROM ria_profiles
                WHERE COALESCE(to_jsonb(ria_profiles)->>'individual_crd',finra_crd)=ANY(:crds) LIMIT 30"""),
                    {"crds": crds},
                )
                .scalars()
                .all()
            )
    result = []
    visible = OneLocationAgentService().search_directory_candidates(
        owner_user_id=viewer,
        candidate_user_ids=list(ids),
        limit=max(30, len(ids)),
        include_recommendations=service is None,
    )
    eligible_ids = {person["userId"] for person in visible["items"]}
    seen_person_refs: set[str] = set()
    by_crd: dict[str, int] = {}
    ordered_candidate_ids = [
        uid for uid in dict.fromkeys(ids) if uid and uid != viewer and uid in eligible_ids
    ]
    if not ordered_candidate_ids:
        return {"items": [], "hasMore": has_more}

    verified_statuses = {str(s).strip().lower() for s in RIAIAMService._RIA_VERIFIED_STATUSES}
    with database.engine.begin() as conn:
        caps = _get_schema_capabilities(conn, database.engine)
        if not caps["iam_ready"]:
            raise FinanceSharingError("FINANCE_SHARE_NOT_READY", 503)
        has_contacts = caps["has_contacts"]
        has_mp = caps["has_mp"]
        has_firms = caps["has_firms"]

        batch_rows = (
            conn.execute(
                text(
                    """SELECT to_jsonb(r)->>'id' AS ria_profile_id,
                    r.user_id,
                    p.public_person_ref,
                    r.display_name,
                    COALESCE(to_jsonb(r)->>'advisory_status', r.verification_status, 'draft') AS advisory_status,
                    COALESCE(to_jsonb(r)->>'bio', '') AS bio,
                    COALESCE(to_jsonb(r)->'services_offered', '[]'::jsonb) AS services_offered,
                    COALESCE(to_jsonb(r)->'fee_structure', '[]'::jsonb) AS fee_structure,
                    COALESCE(to_jsonb(r)->'certifications', '[]'::jsonb) AS certifications,
                    COALESCE(
                        NULLIF(to_jsonb(r)->>'individual_crd', ''),
                        NULLIF(to_jsonb(r)->>'finra_crd', ''),
                        NULLIF(to_jsonb(r)->>'license_number', '')
                    ) AS crd,
                    NULLIF(to_jsonb(r)->>'regulator', '') AS regulator,
                    NULLIF(to_jsonb(r)->>'min_engagement_amount', '') AS min_engagement_amount,
                    COALESCE(NULLIF(to_jsonb(r)->>'min_engagement_currency', ''), 'USD') AS min_engagement_currency,
                    k.key_id,
                    k.public_key_jwk
                    FROM ria_profiles r
                    JOIN actor_profiles p ON p.user_id = r.user_id
                    LEFT JOIN LATERAL (
                        SELECT key_id, public_key_jwk
                        FROM one_location_recipient_keys
                        WHERE user_id = r.user_id AND status = 'active'
                        ORDER BY created_at DESC LIMIT 1
                    ) k ON true
                    WHERE r.user_id = ANY(:uids)
                      AND NOT EXISTS (
                        SELECT 1 FROM direct_message_blocks
                        WHERE (blocker_user_id = :viewer AND blocked_user_id = r.user_id)
                           OR (blocker_user_id = r.user_id AND blocked_user_id = :viewer)
                      )"""
                ),
                {"uids": ordered_candidate_ids, "viewer": viewer},
            )
            .mappings()
            .all()
        )
        rows_by_uid: dict[str, Any] = {str(r["user_id"]): r for r in batch_rows}

        contacts_by_uid: dict[str, tuple[str | None, str | None]] = {}
        if has_contacts and rows_by_uid:
            contact_rows = (
                conn.execute(
                    text(
                        """SELECT DISTINCT ON (user_id)
                        user_id,
                        NULLIF(CONCAT_WS(', ', NULLIF(city, ''), NULLIF(area_locality, '')), '') AS city_area,
                        NULLIF(country_code, '') AS country_code
                        FROM ria_business_contacts
                        WHERE user_id = ANY(:uids)
                        ORDER BY user_id"""
                    ),
                    {"uids": list(rows_by_uid.keys())},
                )
                .mappings()
                .all()
            )
            contacts_by_uid = {
                str(cr["user_id"]): (cr["city_area"], cr["country_code"]) for cr in contact_rows
            }

        mp_hint_by_uid: dict[str, str | None] = {}
        if has_mp and rows_by_uid:
            mp_rows = (
                conn.execute(
                    text(
                        """SELECT DISTINCT ON (user_id)
                        user_id,
                        NULLIF(location_hint, '') AS location_hint
                        FROM marketplace_public_profiles
                        WHERE user_id = ANY(:uids)
                        ORDER BY user_id"""
                    ),
                    {"uids": list(rows_by_uid.keys())},
                )
                .mappings()
                .all()
            )
            mp_hint_by_uid = {str(mr["user_id"]): mr["location_hint"] for mr in mp_rows}

        firm_by_rid: dict[str, str | None] = {}
        if has_firms and rows_by_uid:
            rids = [
                str(r["ria_profile_id"]).strip()
                for r in rows_by_uid.values()
                if str(r["ria_profile_id"] or "").strip()
            ]
            if rids:
                firm_rows = (
                    conn.execute(
                        text(
                            """SELECT DISTINCT ON (fm.ria_profile_id::text)
                            fm.ria_profile_id::text AS ria_profile_id,
                            NULLIF(rf.legal_name, '') AS legal_name
                            FROM ria_firm_memberships fm
                            JOIN ria_firms rf ON rf.id = fm.firm_id
                            WHERE fm.ria_profile_id::text = ANY(:rids)
                            ORDER BY fm.ria_profile_id::text, fm.created_at DESC"""
                        ),
                        {"rids": rids},
                    )
                    .mappings()
                    .all()
                )
                firm_by_rid = {str(fr["ria_profile_id"]): fr["legal_name"] for fr in firm_rows}

        for uid in ordered_candidate_ids:
            row = rows_by_uid.get(uid)
            if not row or not row["public_person_ref"]:
                continue
            status_val = str(row["advisory_status"] or "").strip().lower()
            crd_raw = str(row["crd"] or "").strip()
            crd_key = crd_raw.lower()
            name_lower = str(row["display_name"] or "").strip().lower()
            firm_name = firm_by_rid.get(str(row["ria_profile_id"] or "").strip()) or None
            if (
                status_val == "bypassed"
                or status_val not in verified_statuses
                or crd_key.startswith(("dev_uat", "dev-uat", "uat-qa"))
                or "dev/uat" in name_lower
                or is_dummy_advisor_profile(
                    name=row["display_name"],
                    crd=crd_raw,
                    firm_name=firm_name,
                )
            ):
                continue
            person_ref = str(row["public_person_ref"])
            if person_ref in seen_person_refs:
                continue
            city_area, country_code = contacts_by_uid.get(uid, (None, None))
            locality = city_area or country_code or mp_hint_by_uid.get(uid) or None
            fee_list = [
                str(item).strip() for item in (row["fee_structure"] or []) if str(item).strip()
            ]
            min_eng_raw = row["min_engagement_amount"]
            fee_parts = list(fee_list)
            if min_eng_raw:
                try:
                    min_val = float(min_eng_raw)
                    if min_val > 0:
                        min_label = (
                            f"${min_val / 1000:.0f}K min"
                            if min_val >= 1000
                            else f"${min_val:,.0f} min"
                        )
                        fee_parts.append(min_label)
                except (TypeError, ValueError):
                    pass
            certs = [
                str(item).strip() for item in (row["certifications"] or []) if str(item).strip()
            ]
            raw_fee_summary = " · ".join(fee_parts) if fee_parts else "Fee schedule per Form ADV"
            if (
                not _NUMERIC_FEE_RATE_RE.search(raw_fee_summary)
                and crd_key in _SYNTHETIC_DEMO_ADVISOR_FEE_SCHEDULES
            ):
                raw_fee_summary = _SYNTHETIC_DEMO_ADVISOR_FEE_SCHEDULES[crd_key]
            fee_summary = format_numeric_fee_summary(
                raw_fee_summary,
                name=row["display_name"],
                bio=row["bio"],
                certifications=certs,
                services=list(row["services_offered"] or []),
                fee_structure=fee_list,
            )
            raw_regulator = str(row["regulator"] or "").strip()
            inferred_regulator = (
                raw_regulator if raw_regulator else ("SEC / FINRA" if crd_raw else None)
            )
            candidate = {
                "userId": uid,
                "riaProfileId": str(row["ria_profile_id"] or "").strip() or None,
                "personRef": person_ref,
                "name": row["display_name"],
                "bio": (row["bio"] or "")[:250],
                "crd": crd_raw or None,
                "regulator": inferred_regulator,
                "firmName": firm_name,
                "locality": locality,
                "feeStructure": fee_list,
                "feeSummary": fee_summary,
                "certifications": certs,
                "rating": None,
                "reviewCount": 0,
                "verified": True,
                "servicesOffered": list(row["services_offered"] or []),
                "keyId": row["key_id"],
                "publicKeyJwk": row["public_key_jwk"],
                "ready": bool(row["key_id"]),
            }
            if crd_key and crd_key in by_crd:
                existing_idx = by_crd[crd_key]
                if candidate["ready"] and not result[existing_idx]["ready"]:
                    result[existing_idx] = candidate
                    seen_person_refs.add(person_ref)
                continue
            seen_person_refs.add(person_ref)
            if crd_key:
                by_crd[crd_key] = len(result)
            result.append(candidate)
    ranked = rank_candidates_by_persona(result, persona)
    return {"items": ranked, "hasMore": has_more}
