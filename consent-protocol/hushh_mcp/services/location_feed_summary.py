"""Owner-only live Feed facts, independent of the capped Location inventory.

No coordinates, names or ciphertext enter this projection. Grants count only
after their initial envelope committed. Account lifecycle is checked by the
caller using the same directory authority as the Location workspace.
"""

from collections.abc import Mapping, Sequence, Set
from datetime import datetime, timezone
from typing import Any

FEED_SUMMARY_SQL = """WITH confirmed AS (
  SELECT g.recipient_user_id AS peer_id, g.expires_at,
    NULLIF(g.metadata->>'starts_at','')::timestamptz AS starts_at
  FROM one_location_share_grants g
  JOIN one_location_envelopes e ON e.id=g.latest_envelope_id AND e.grant_id=g.id
    AND e.owner_user_id=g.owner_user_id AND e.recipient_user_id=g.recipient_user_id
  WHERE g.owner_user_id=:user_id AND g.recipient_user_id<>:user_id
    AND g.status='active' AND ((g.expires_at IS NULL AND g.duration_mode='until_stopped')
      OR g.expires_at>clock_timestamp())
    AND COALESCE(g.metadata->>'share_kind','share')<>'pin'
), facts AS (
  SELECT 'sharing' AS kind, peer_id, count(*) AS count,
    min(expires_at) AS next_change_at FROM confirmed
  WHERE starts_at IS NULL OR starts_at<=clock_timestamp() GROUP BY peer_id
  UNION ALL
  SELECT 'scheduled',peer_id,0,min(starts_at) FROM confirmed
  WHERE starts_at>clock_timestamp() GROUP BY peer_id
  UNION ALL
  SELECT 'links',NULL,count(*),min(expires_at) FROM one_location_public_invites
  WHERE owner_user_id=:user_id AND status='active' AND expires_at>clock_timestamp()
)
SELECT * FROM facts
"""


def _time(value: Any) -> datetime | None:
    if isinstance(value, datetime):
        return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        return parsed.replace(tzinfo=timezone.utc) if parsed.tzinfo is None else parsed
    except (TypeError, ValueError):
        return None


def project_feed_summary(
    rows: Sequence[Mapping[str, Any]],
    active_peer_ids: Set[str],
    *,
    pending_requests: Sequence[Mapping[str, Any]] = (),
    owner_id: str = "",
) -> dict[str, Any]:
    """Count verified identities and the complete, canonical request projection.

    Request payloads already apply linked/legacy deadlines and account lifecycle.
    Do not recreate those rules with a second nullable-expiry interpretation.
    """
    if not any(row.get("kind") == "links" for row in rows):
        raise ValueError("Location Feed summary is incomplete")
    admitted = [
        row for row in rows if row.get("peer_id") is None or row["peer_id"] in active_peer_ids
    ]
    pending = [
        row
        for row in pending_requests
        if row.get("status") == "pending"
        and row.get("ownerUserId") == owner_id
        and row.get("requesterUserId") != owner_id
    ]
    deadlines = [row.get("next_change_at") for row in admitted] + [
        row.get("expiresAt") for row in pending
    ]
    changes = [at for value in deadlines if (at := _time(value)) is not None]
    return {
        "sharingPeopleCount": len({row["peer_id"] for row in admitted if row["kind"] == "sharing"}),
        "publicLinkCount": sum(int(row["count"]) for row in admitted if row["kind"] == "links"),
        "pendingRequestCount": len(pending),
        "nextChangeAt": min(changes).isoformat() if changes else None,
    }


OWNER_GRANTS_STATE_SQL = """
SELECT
  g.*,
  r.display_name AS recipient_display_name,
  r.photo_url AS recipient_photo_url,
  r.custom_photo_url AS recipient_custom_photo_url,
  r.phone_number AS recipient_phone_number
FROM one_location_share_grants g
LEFT JOIN actor_identity_cache r ON r.user_id = g.recipient_user_id
WHERE g.owner_user_id = :user_id
ORDER BY CASE WHEN g.status='active' AND (g.expires_at IS NULL OR g.expires_at>clock_timestamp()) THEN 0 ELSE 1 END,
  g.created_at DESC, g.id DESC
LIMIT CASE WHEN CAST(:source_limit AS integer) IS NULL THEN NULL ELSE GREATEST(:source_limit,
  (SELECT count(*) FROM one_location_share_grants active
   WHERE active.owner_user_id=:user_id AND active.status='active'
     AND (active.expires_at IS NULL OR active.expires_at>clock_timestamp()))) END
"""


ACCESS_REQUESTS_STATE_SQL = """
SELECT
  req.*,
  requester.display_name AS requester_display_name,
  requester.photo_url AS requester_photo_url,
  requester.custom_photo_url AS requester_custom_photo_url,
  requester.phone_number AS requester_phone_number,
  owner.display_name AS owner_display_name,
  owner.photo_url AS owner_photo_url,
  owner.custom_photo_url AS owner_custom_photo_url,
  owner.phone_number AS owner_phone_number,
  extended.expires_at AS extends_grant_expires_at,
  (
    req.expires_at IS NULL
    AND req.referred_by_user_id IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM one_location_referrals referral
      WHERE referral.request_id = req.id
    )
    AND NOT EXISTS (
      SELECT 1 FROM one_location_public_invite_submissions submission
      WHERE submission.request_id = req.id
    )
  ) AS legacy_direct_request
FROM one_location_access_requests req
LEFT JOIN actor_identity_cache requester ON requester.user_id = req.requester_user_id
LEFT JOIN actor_identity_cache owner ON owner.user_id = req.owner_user_id
-- The live share an extra-time ask is about. Joined here so both
-- sides can render "3 more hours on top of the 45 minutes left"
-- from the state they already load, with no per-row round trip.
LEFT JOIN one_location_share_grants extended ON extended.id = req.extends_grant_id
WHERE req.owner_user_id = :user_id OR req.requester_user_id = :user_id
ORDER BY CASE WHEN req.owner_user_id=:user_id AND req.status='pending'
  AND (req.expires_at IS NULL OR req.expires_at>clock_timestamp()) THEN 0 ELSE 1 END,
  req.requested_at DESC, req.id DESC
LIMIT CASE WHEN CAST(:source_limit AS integer) IS NULL THEN NULL ELSE GREATEST(:source_limit,
  (SELECT count(*) FROM one_location_access_requests pending
   WHERE pending.owner_user_id=:user_id AND pending.status='pending'
     AND (pending.expires_at IS NULL OR pending.expires_at>clock_timestamp()))) END
"""
