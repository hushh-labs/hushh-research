CREATE OR REPLACE FUNCTION metrics_dashboard.referral_rankings_for_viewer(
  after_rank integer, requested_snapshot_id uuid, viewer_user_id text
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE base jsonb; viewer_owner_id text; overview jsonb; period_starts_at timestamptz; active_period_id text;
BEGIN
  IF row_security_active('public.connection_requests'::regclass)
     OR row_security_active('public.one_referral_relationships'::regclass) THEN
    RAISE EXCEPTION 'Referral visibility projection unavailable';
  END IF;
  base := metrics_dashboard.referral_rankings(after_rank, requested_snapshot_id)
    || jsonb_build_object('identityProjectionVersion', 2);
  IF base->>'state' <> 'available' THEN RETURN base; END IF;
  IF to_regclass('public.one_referral_active_period') IS NOT NULL THEN
    EXECUTE 'SELECT period_id, starts_at FROM public.one_referral_active_period'
      INTO active_period_id, period_starts_at;
    IF active_period_id IS NOT NULL AND period_starts_at IS NOT NULL THEN
      base := base || jsonb_build_object('period',jsonb_build_object('startsAt',period_starts_at));
    END IF;
    IF period_starts_at IS NOT NULL
       AND row_security_active('public.one_referral_attributions'::regclass) THEN
      RAISE EXCEPTION 'Referral attribution projection unavailable';
    END IF;
  END IF;
  -- Aggregate the selected snapshot once, independently of the 20-row cursor.
  -- Referral outcomes are current relationship counts for those members; coins
  -- remain the published cumulative score, not a sum of score-ledger events.
  IF after_rank=0 THEN
  WITH members AS MATERIALIZED (
    SELECT user_id, cumulative_points FROM public.one_referral_leaderboard_snapshot_entries
    WHERE snapshot_id=(base->>'snapshotId')::uuid
  ), scores AS (
    SELECT count(*) AS members, COALESCE(sum(cumulative_points),0) AS points,
      count(*) FILTER (WHERE cumulative_points>0) AS earning,
      count(*) FILTER (WHERE cumulative_points<=0) AS non_positive,
      count(*) FILTER (WHERE cumulative_points>0 AND cumulative_points<100) AS under_100,
      count(*) FILTER (WHERE cumulative_points>=100 AND cumulative_points<500) AS under_500,
      count(*) FILTER (WHERE cumulative_points>=500 AND cumulative_points<1000) AS under_1000,
      count(*) FILTER (WHERE cumulative_points>=1000) AS over_1000
    FROM members
  ), outcomes AS (
    SELECT count(*) FILTER (WHERE rel.status='qualified') AS qualified,
      count(*) FILTER (WHERE rel.status IN ('attributed','signed_up','phone_verified','onboarded','engaging')) AS progressing
    FROM public.one_referral_relationships rel
    WHERE EXISTS (SELECT 1 FROM members m WHERE m.user_id=rel.referrer_user_id)
      -- Keep the tracked-status filters here and in ref_counts aligned.
      AND rel.status IN ('qualified','attributed','signed_up','phone_verified','onboarded','engaging')
      -- The base validates this optional column before an activated-period read.
      -- JSON lookup keeps the pre-480 relationship shape install-compatible.
      AND (period_starts_at IS NULL OR (to_jsonb(rel)->>'scoring_period_id'=active_period_id AND EXISTS (
        SELECT 1 FROM public.one_referral_attributions a
        WHERE a.id=rel.attribution_id AND a.first_seen_at>=period_starts_at)))
  ) SELECT jsonb_build_object('memberCount', scores.members, 'totalPoints', scores.points,
    'earningMembers', earning, 'qualifiedCount', qualified, 'inProgressCount', progressing,
    'countsAsOf', CURRENT_TIMESTAMP, 'scoreBands', jsonb_build_array(
      jsonb_build_object('band','nonPositive','members',non_positive),
      jsonb_build_object('band','under100','members',under_100),
      jsonb_build_object('band','under500','members',under_500),
      jsonb_build_object('band','under1000','members',under_1000),
      jsonb_build_object('band','1000plus','members',over_1000))) INTO overview FROM scores CROSS JOIN outcomes;
  base := base || jsonb_build_object('overview', overview);
  END IF;
  SELECT owner_user_id INTO viewer_owner_id
    FROM metrics_dashboard.referral_identities(ARRAY[viewer_user_id])
    WHERE owner_user_id=viewer_user_id AND identity_uid=viewer_user_id;
  IF viewer_user_id IS NOT NULL AND viewer_owner_id IS NULL THEN
    base := base || jsonb_build_object('viewerStatus','verification-required');
  END IF;
  RETURN jsonb_set(base, '{entries}', (
    SELECT COALESCE(jsonb_agg(row.item || jsonb_build_object(
      'memberUserId', entry.user_id,
      'memberIdentityUid', admitted.identity_uid,
      'profileUserId', CASE WHEN viewer_owner_id IS NOT NULL AND (
          entry.user_id=viewer_owner_id OR eligible.user_id IS NOT NULL
        ) THEN admitted.owner_user_id END,
      'profileName', NULL,
      'qualifiedCount', COALESCE(ref_counts.qualified_count, 0),
      'inProgressCount', COALESCE(ref_counts.in_progress_count, 0)
    ) ORDER BY entry.rank), '[]'::jsonb)
    FROM jsonb_array_elements(base->'entries') row(item)
    JOIN public.one_referral_leaderboard_snapshot_entries entry
      ON entry.snapshot_id=(base->>'snapshotId')::uuid AND entry.rank=(row.item->>'rank')::integer
    LEFT JOIN LATERAL (
      SELECT
        COUNT(*) FILTER (WHERE rel.status='qualified')::integer AS qualified_count,
        COUNT(*) FILTER (WHERE rel.status IN ('attributed','signed_up','phone_verified','onboarded','engaging'))::integer AS in_progress_count
      FROM public.one_referral_relationships rel
      WHERE rel.referrer_user_id=entry.user_id
        AND rel.status IN ('qualified','attributed','signed_up','phone_verified','onboarded','engaging')
        AND (period_starts_at IS NULL OR (to_jsonb(rel)->>'scoring_period_id'=active_period_id AND EXISTS (
          SELECT 1 FROM public.one_referral_attributions a
          WHERE a.id=rel.attribution_id AND a.first_seen_at>=period_starts_at)))
    ) ref_counts ON true
    LEFT JOIN metrics_dashboard.referral_identities(ARRAY[entry.user_id]) admitted
      ON admitted.owner_user_id=entry.user_id
    LEFT JOIN public.actor_profiles eligible ON eligible.user_id=admitted.owner_user_id
      AND viewer_owner_id IS NOT NULL AND eligible.user_id<>viewer_owner_id
      AND eligible.public_profile_status='active'
      AND NOT EXISTS (SELECT 1 FROM public.connection_requests blocked
        WHERE blocked.status='rejected' AND blocked.metadata->>'blocked_by' IS NOT NULL AND (
          (blocked.requester_user_id=viewer_owner_id AND blocked.addressee_user_id=eligible.user_id)
          OR (blocked.addressee_user_id=viewer_owner_id AND blocked.requester_user_id=eligible.user_id)))
      AND (
        eligible.directory_listed=TRUE
        OR (eligible.directory_listed IS NULL AND EXISTS (
          SELECT 1 FROM public.vault_keys vault WHERE vault.user_id=eligible.user_id
            AND vault.vault_status='active' AND vault.environment_enrolled_at IS NOT NULL))
        OR EXISTS (SELECT 1 FROM public.connections edge WHERE edge.status='active' AND (
          (edge.user_a_id=viewer_owner_id AND edge.user_b_id=eligible.user_id)
          OR (edge.user_b_id=viewer_owner_id AND edge.user_a_id=eligible.user_id)))
        OR EXISTS (SELECT 1 FROM public.connection_requests pending WHERE pending.status='pending' AND (
          (pending.requester_user_id=viewer_owner_id AND pending.addressee_user_id=eligible.user_id)
          OR (pending.addressee_user_id=viewer_owner_id AND pending.requester_user_id=eligible.user_id)))
        OR EXISTS (SELECT 1 FROM public.trusted_connections edge WHERE edge.status='active' AND (
          (edge.owner_user_id=viewer_owner_id AND edge.trusted_user_id=eligible.user_id)
          OR (edge.trusted_user_id=viewer_owner_id AND edge.owner_user_id=eligible.user_id)))
      )
  ));
END;
$$;
REVOKE ALL ON FUNCTION metrics_dashboard.referral_rankings_for_viewer(integer,uuid,text) FROM PUBLIC;
