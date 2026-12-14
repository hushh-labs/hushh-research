-- UAT overlay only. Canonical migrator owns the per-entry transaction.
-- Failure leaves 480-481 installed but inert; no scoring period is activated here.
-- Matrix source: hushh-labs/hussh-matrix-dashboard e0f8ced3c08956799dc9bdc81c5c1667aac3931c
-- Path: src/server/referral-rankings.sql
-- Raw SHA256: b7fe862e87f8998b95259124e765ed5d53ce1bbddcfba79e03a74e4136dc30a9 (15129 bytes)
-- Allowed predecessors: main 64fe5f1ec3b7301b66843b9a1f82b671e4b4267b, dc710a6ece (#369), or the pinned reader.
-- Never create an owner, change ownership, switch roles or widen a grant.
DO $matrix483_preflight$
DECLARE
  source_name text;
  source_id oid;
  object_ids oid[] := ARRAY[
    to_regprocedure('metrics_dashboard.referral_rankings(integer,uuid)')::oid,
    to_regprocedure('metrics_dashboard.referral_identities(text[])')::oid,
    to_regprocedure('metrics_dashboard.referral_rankings_for_viewer(integer,uuid,text)')::oid];
BEGIN
  IF to_regnamespace('metrics_dashboard') IS NULL
     OR array_position(object_ids,NULL) IS NOT NULL THEN
    RAISE EXCEPTION '483 requires existing Matrix schema and all three functions; approved SQL owner installation required';
  END IF;
  IF NOT has_database_privilege(current_user,current_database(),'CREATE')
     OR NOT has_schema_privilege(current_user,'metrics_dashboard','USAGE')
     OR NOT has_schema_privilege(current_user,'metrics_dashboard','CREATE')
     OR EXISTS (SELECT 1 FROM pg_proc WHERE oid=ANY(object_ids)
       AND NOT pg_has_role(current_user,proowner,'USAGE'))
     OR EXISTS (
       WITH RECURSIVE inherited(role_oid) AS (
         SELECT current_user::regrole::oid UNION
         SELECT m.roleid FROM pg_auth_members m JOIN inherited i ON m.member=i.role_oid
         JOIN pg_roles r ON r.oid=m.member
         WHERE COALESCE((to_jsonb(m)->>'inherit_option')::boolean,r.rolinherit))
       SELECT 1 FROM pg_proc p WHERE p.oid=ANY(object_ids)
         AND p.proowner NOT IN (SELECT role_oid FROM inherited)) THEN
    RAISE EXCEPTION '483 current role lacks immediately inherited ownership or schema/database CREATE; approved SQL owner installation required';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc WHERE oid=ANY(object_ids) AND (
       NOT prosecdef OR provolatile <> 's'
       OR proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']::text[]
       OR md5(prosrc) NOT IN ('4a34a5ba7d88fdc69df611c13bbd188b','7dd59f4c631edd244eb75a0a32a3cb5a','37afc899dc6813d9d55ca850c583515a','976ccdc2811601e00123cdc37f716889','ab249f7184a1d077f24eb9397160c797','7dd59f4c631edd244eb75a0a32a3cb5a','eaef0dfa9525a8ec087f1df9a71c751b')
       OR EXISTS (SELECT 1 FROM aclexplode(COALESCE(proacl,acldefault('f',proowner))) a
                  WHERE a.grantee=0 AND a.privilege_type='EXECUTE'))) THEN
    RAISE EXCEPTION '483 installed projection is not an approved predecessor or has PUBLIC execute; approved SQL owner review required';
  END IF;
  -- Replacement preserves SECURITY DEFINER owners. The migrator's own reads
  -- cannot prove that those retained owners can read newly installed sources.
  FOREACH source_name IN ARRAY ARRAY[
    'public.one_referral_leaderboard_snapshots','public.one_referral_leaderboard_snapshot_entries',
    'public.one_referral_display_handles','public.one_referral_relationships','public.one_referral_attributions',
    'public.account_generations','public.account_deletion_tombstones','public.actor_profiles',
    'public.vault_keys','public.connections','public.connection_requests','public.trusted_connections',
    'public.actor_identity_cache','public.marketplace_public_profiles','public.ria_profiles',
    'public.one_referral_active_period','public.one_referral_scoring_periods'] LOOP
    source_id := to_regclass(source_name)::oid;
    IF source_id IS NULL OR EXISTS (
      SELECT 1 FROM pg_proc p WHERE p.oid=ANY(object_ids)
        AND (NOT has_schema_privilege(p.proowner,'public','USAGE')
          OR NOT has_table_privilege(p.proowner,source_id,'SELECT'))) THEN
      RAISE EXCEPTION '483 preserved projection owner lacks required source SELECT; approved SQL owner review required';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_proc p JOIN pg_roles owner_role ON owner_role.oid=p.proowner
        CROSS JOIN pg_class source_relation
      WHERE p.oid=ANY(object_ids) AND source_relation.oid=source_id
        AND source_relation.relrowsecurity AND NOT (
          owner_role.rolsuper OR owner_role.rolbypassrls OR (
            NOT source_relation.relforcerowsecurity
            AND pg_has_role(p.proowner,source_relation.relowner,'USAGE')))) THEN
      RAISE EXCEPTION '483 preserved projection owner has filtered source reads; approved SQL owner review required';
    END IF;
  END LOOP;
  PERFORM set_config('hushh.matrix483_before',
    (SELECT jsonb_agg(jsonb_build_array(oid,proowner,proacl::text) ORDER BY oid)::text
     FROM pg_proc WHERE oid=ANY(object_ids)),true);
END $matrix483_preflight$;
-- BEGIN EXACT MATRIX SOURCE (UTF-8 LF; hash covers only the bytes between markers)
-- Read-only projection of the One app's published leaderboard, fixed at 20 rows.
-- Install under the application schema owner; grant only EXECUTE to the reader.
-- This base projection returns chosen aliases only. The separate viewer-aware
-- projection below supplies directory-eligible profile candidates to the server.
CREATE SCHEMA IF NOT EXISTS metrics_dashboard;
CREATE OR REPLACE FUNCTION metrics_dashboard.referral_rankings(
  after_rank integer DEFAULT 0, requested_snapshot_id uuid DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  selected_id uuid;
  generated_at timestamptz;
  active_period_id text;
BEGIN
  IF after_rank IS NULL OR after_rank < 0 OR after_rank > 999999999
     OR (after_rank > 0 AND requested_snapshot_id IS NULL) THEN
    RAISE EXCEPTION 'Invalid leaderboard cursor';
  END IF;
  -- Install before One migration 480. Dynamic reads keep the optional schema
  -- out of the legacy query plan; an inert installation retains old standings.
  IF to_regclass('public.one_referral_active_period') IS NOT NULL
     OR to_regclass('public.one_referral_scoring_periods') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_attribute WHERE NOT attisdropped AND (
       (attrelid='public.one_referral_relationships'::regclass AND attname='scoring_period_id')
       OR (attrelid='public.one_referral_leaderboard_snapshots'::regclass AND attname='period_id'))) THEN
    IF to_regclass('public.one_referral_active_period') IS NULL
       OR to_regclass('public.one_referral_scoring_periods') IS NULL
       OR NOT EXISTS (SELECT 1 FROM pg_attribute
         WHERE attrelid='public.one_referral_relationships'::regclass
           AND attname='scoring_period_id' AND NOT attisdropped)
       OR NOT EXISTS (SELECT 1 FROM pg_attribute
         WHERE attrelid='public.one_referral_leaderboard_snapshots'::regclass
           AND attname='period_id' AND NOT attisdropped) THEN
      RAISE EXCEPTION 'Referral period projection unavailable';
    END IF;
    IF row_security_active('public.one_referral_scoring_periods'::regclass) THEN
      RAISE EXCEPTION 'Referral period projection unavailable';
    END IF;
    EXECUTE 'SELECT period_id FROM public.one_referral_active_period' INTO active_period_id;
  END IF;
  IF active_period_id IS NULL THEN
    SELECT s.snapshot_id, s.generated_at INTO selected_id, generated_at
    FROM public.one_referral_leaderboard_snapshots s
    WHERE requested_snapshot_id IS NULL OR s.snapshot_id = requested_snapshot_id
    ORDER BY s.generated_at DESC, s.snapshot_id LIMIT 1;
  ELSE
    EXECUTE 'SELECT s.snapshot_id, s.generated_at
      FROM public.one_referral_leaderboard_snapshots s
      WHERE s.period_id=$1 AND ($2 IS NULL OR s.snapshot_id=$2)
      ORDER BY s.generated_at DESC, s.snapshot_id LIMIT 1'
      INTO selected_id, generated_at USING active_period_id, requested_snapshot_id;
  END IF;
  IF selected_id IS NULL THEN
    RETURN jsonb_build_object('state', CASE WHEN requested_snapshot_id IS NULL THEN 'waiting' ELSE 'expired' END,
      'snapshotId', NULL, 'snapshotGeneratedAt', NULL, 'entryCount', NULL,
      'entries', '[]'::jsonb, 'nextAfterRank', NULL);
  END IF;
  RETURN (
    WITH page AS (
      SELECT e.rank, e.cumulative_points AS points,
        COALESCE(NULLIF(btrim(h.handle), ''), 'Anonymous referrer') AS handle
      FROM public.one_referral_leaderboard_snapshot_entries e
      LEFT JOIN public.one_referral_display_handles h ON h.user_id = e.user_id
      WHERE e.snapshot_id = selected_id AND e.rank > after_rank
      ORDER BY e.rank LIMIT 20
    )
    SELECT jsonb_build_object('state', 'available', 'snapshotId', selected_id,
      'snapshotGeneratedAt', generated_at,
      -- A snapshot header can outlive deleted entries; count stored rows.
      'entryCount', (SELECT count(*) FROM public.one_referral_leaderboard_snapshot_entries WHERE snapshot_id = selected_id),
      'entries', (SELECT COALESCE(jsonb_agg(jsonb_build_object('rank', rank, 'handle', handle, 'points', points) ORDER BY rank), '[]'::jsonb) FROM page),
      'nextAfterRank', CASE WHEN EXISTS (
        SELECT 1 FROM public.one_referral_leaderboard_snapshot_entries
        WHERE snapshot_id = selected_id AND rank > (SELECT max(rank) FROM page)
      ) THEN (SELECT max(rank) FROM page) ELSE NULL END
    )
  );
END;
$$;
REVOKE ALL ON FUNCTION metrics_dashboard.referral_rankings(integer,uuid) FROM PUBLIC;

-- Exact-owner projection shared with One's account_generation_sql.py.
-- Install after account_generations and deletion tombstones; unavailable or
-- row-filtered lifecycle tables must never authorize a legacy fallback.
CREATE OR REPLACE FUNCTION metrics_dashboard.referral_identities(requested_owners text[])
RETURNS TABLE(owner_user_id text, identity_uid text)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF cardinality(requested_owners) > 20
     OR to_regclass('public.account_generations') IS NULL
     OR to_regclass('public.account_deletion_tombstones') IS NULL THEN
    RAISE EXCEPTION 'Referral identity projection unavailable';
  END IF;
  IF row_security_active('public.account_generations'::regclass)
     OR row_security_active('public.account_deletion_tombstones'::regclass) THEN
    RAISE EXCEPTION 'Referral identity projection unavailable';
  END IF;
  RETURN QUERY
    SELECT requested.owner,
      CASE WHEN g.owner_id=requested.owner THEN g.identity_uid ELSE requested.owner END
    FROM unnest(requested_owners) requested(owner)
    LEFT JOIN public.account_generations g
      ON g.owner_hash='sha256:'||encode(sha256(convert_to(requested.owner,'UTF8')),'hex')
    LEFT JOIN public.account_deletion_tombstones t
      ON t.user_id_hash='sha256:'||encode(sha256(convert_to(requested.owner,'UTF8')),'hex')
    WHERE t.user_id_hash IS NULL AND
      ((g.owner_id=requested.owner AND g.retired_at IS NULL) OR
       (g.owner_hash IS NULL AND requested.owner !~ '^acct_[0-9a-f]{32}$'));
END;
$$;
REVOKE ALL ON FUNCTION metrics_dashboard.referral_identities(text[]) FROM PUBLIC;

-- The supplied viewer ID is a verified Firebase UID, not permission to acquire
-- its newest application account. Only an exact active UID-equal owner qualifies.
-- Replacement-owner profile visibility requires an admitted One session; this
-- reporting projection must not invent its generation/freshness claims.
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
  RETURN jsonb_set(base, '{entries}', (
    SELECT COALESCE(jsonb_agg(row.item || jsonb_build_object(
      'memberUserId', entry.user_id,
      'memberIdentityUid', admitted.identity_uid,
      'profileUserId', CASE WHEN viewer_owner_id IS NOT NULL AND (
          entry.user_id=viewer_owner_id OR eligible.user_id IS NOT NULL
        ) THEN admitted.owner_user_id END,
      'profileName', CASE WHEN NULLIF(btrim(chosen_alias.handle), '') IS NULL
        AND entry.user_id<>viewer_owner_id THEN label.name END,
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
    LEFT JOIN public.one_referral_display_handles chosen_alias ON chosen_alias.user_id=entry.user_id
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
    LEFT JOIN public.actor_identity_cache identity ON identity.user_id=eligible.user_id
    LEFT JOIN public.marketplace_public_profiles marketplace ON marketplace.user_id=eligible.user_id
    LEFT JOIN public.ria_profiles ria ON ria.user_id=eligible.user_id
    LEFT JOIN LATERAL (
      SELECT btrim(candidate.value) AS name
      FROM (VALUES (identity.display_name, 1), (marketplace.display_name, 2), (ria.display_name, 3)) candidate(value, priority)
      WHERE NULLIF(btrim(candidate.value), '') IS NOT NULL
        AND btrim(candidate.value)<>entry.user_id AND lower(btrim(candidate.value)) NOT LIKE 'ria:%'
        AND strpos(candidate.value, '@')=0
        AND btrim(candidate.value) !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        AND (strpos(btrim(candidate.value), ' ')>0 OR length(btrim(candidate.value))<20)
        AND btrim(candidate.value) !~ '^\+?[0-9[:space:]().-]{6,}$'
      ORDER BY candidate.priority LIMIT 1
    ) label ON true
  ));
END;
$$;
REVOKE ALL ON FUNCTION metrics_dashboard.referral_rankings_for_viewer(integer,uuid,text) FROM PUBLIC;
-- END EXACT MATRIX SOURCE
DO $matrix483_postflight$
BEGIN
  IF current_setting('hushh.matrix483_before')::jsonb IS DISTINCT FROM (
    SELECT jsonb_agg(jsonb_build_array(oid,proowner,proacl::text) ORDER BY oid)
    FROM pg_proc WHERE oid=ANY(ARRAY[
      to_regprocedure('metrics_dashboard.referral_rankings(integer,uuid)')::oid,
      to_regprocedure('metrics_dashboard.referral_identities(text[])')::oid,
      to_regprocedure('metrics_dashboard.referral_rankings_for_viewer(integer,uuid,text)')::oid])) THEN
    RAISE EXCEPTION '483 refused owner or ACL change; entire migration must roll back';
  END IF;
END $matrix483_postflight$;
