"""Map discoverable verified identities to secure review targets, never by name."""

from sqlalchemy import text

from db.db_client import get_db
from hushh_mcp.services.connections_service import ConnectionsService
from hushh_mcp.services.finance_sharing_service import FinanceSharingError, one, require_advisor
from hushh_mcp.services.one_location_agent_service import OneLocationAgentService


def candidates(viewer, *, query="", crds=None, connected=False, page=1, service=None):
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
        limit=30,
        include_recommendations=service is None,
    )
    eligible_ids = {person["userId"] for person in visible["items"]}
    seen_person_refs: set[str] = set()
    by_crd: dict[str, int] = {}
    with database.engine.begin() as conn:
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
        has_contacts = bool(table_flags.get("has_contacts"))
        has_mp = bool(table_flags.get("has_mp"))
        has_firms = bool(table_flags.get("has_firms"))
        for uid in dict.fromkeys(ids):
            if uid == viewer or uid not in eligible_ids:
                continue
            try:
                require_advisor(conn, uid)
            except FinanceSharingError as exc:
                if exc.code == "FINANCE_ADVISOR_NOT_VERIFIED":
                    continue
                raise
            row = one(
                conn,
                """SELECT p.public_person_ref,r.display_name,
                to_jsonb(r)->>'id' AS ria_profile_id,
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
                k.key_id,k.public_key_jwk
                FROM ria_profiles r JOIN actor_profiles p ON p.user_id=r.user_id
                LEFT JOIN LATERAL(SELECT key_id,public_key_jwk FROM one_location_recipient_keys
                    WHERE user_id=r.user_id AND status='active' ORDER BY created_at DESC LIMIT 1) k ON true
                WHERE r.user_id=:uid AND NOT EXISTS(SELECT 1 FROM direct_message_blocks
                    WHERE (blocker_user_id=:viewer AND blocked_user_id=:uid) OR (blocker_user_id=:uid AND blocked_user_id=:viewer))""",
                {"uid": uid, "viewer": viewer},
            )
            if row and row["public_person_ref"]:
                locality = None
                if has_contacts:
                    bc = one(
                        conn,
                        "SELECT NULLIF(CONCAT_WS(', ', NULLIF(city, ''), NULLIF(area_locality, '')), '') AS city_area,"
                        " NULLIF(country_code, '') AS country_code"
                        " FROM ria_business_contacts WHERE user_id = :uid LIMIT 1",
                        {"uid": uid},
                    )
                    if bc:
                        locality = bc["city_area"] or bc["country_code"]
                if not locality and has_mp:
                    mp = one(
                        conn,
                        "SELECT NULLIF(location_hint, '') AS location_hint"
                        " FROM marketplace_public_profiles WHERE user_id = :uid LIMIT 1",
                        {"uid": uid},
                    )
                    if mp:
                        locality = mp["location_hint"]
                firm_name = None
                ria_profile_id = str(row["ria_profile_id"] or "").strip()
                if has_firms and ria_profile_id:
                    firm = one(
                        conn,
                        "SELECT NULLIF(rf.legal_name, '') AS legal_name"
                        " FROM ria_firm_memberships fm"
                        " JOIN ria_firms rf ON rf.id = fm.firm_id"
                        " WHERE fm.ria_profile_id = :pid"
                        " ORDER BY fm.created_at DESC LIMIT 1",
                        {"pid": ria_profile_id},
                    )
                    if firm:
                        firm_name = firm["legal_name"]
                person_ref = str(row["public_person_ref"])
                if person_ref in seen_person_refs:
                    continue
                crd_raw = str(row["crd"] or "").strip()
                crd_key = crd_raw.lower()
                name_lower = str(row["display_name"] or "").strip().lower()
                if crd_key.startswith(("dev_uat", "dev-uat", "uat-qa")) or "dev/uat" in name_lower:
                    continue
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
                fee_summary = " · ".join(fee_parts) if fee_parts else "Fee schedule per Form ADV"
                certs = [
                    str(item).strip() for item in (row["certifications"] or []) if str(item).strip()
                ]
                candidate = {
                    "userId": uid,
                    "personRef": person_ref,
                    "name": row["display_name"],
                    "bio": (row["bio"] or "")[:250],
                    "crd": crd_raw or None,
                    "regulator": row["regulator"] or "SEC / FINRA",
                    "firmName": firm_name or None,
                    "locality": locality or None,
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
    return {"items": result, "hasMore": has_more}
