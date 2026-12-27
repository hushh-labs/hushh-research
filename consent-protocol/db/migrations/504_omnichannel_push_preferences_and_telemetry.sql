-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
--
-- Migration 504: Omnichannel Push Notification Preferences, Multi-Timezone
-- Engagement State, Proactive 6-Slot Daypart/Win-Back Outbox & Zero-PII
-- Attribution Ledger.
--
-- Privacy & governance invariants:
-- - Zero raw email prose, message bodies, financial balances, GPS coordinates,
--   or secret values are ever persisted in these tables.
-- - All user-keyed tables cascade cleanly on actor_profiles deletion and are
--   protected by install_account_deletion_write_guards().
-- - RLS denies anon/authenticated browser roles; service_role only.

ALTER TABLE user_push_installations
  ADD COLUMN IF NOT EXISTS time_zone TEXT
  CHECK (time_zone IS NULL OR char_length(time_zone) BETWEEN 1 AND 64);

CREATE TABLE IF NOT EXISTS one_push_notification_preferences (
  user_id TEXT PRIMARY KEY REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
  messages_and_requests_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  agent_activity_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  daily_brief_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  nudges_and_unfinished_work_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  proactive_opt_in_at TIMESTAMPTZ,
  quiet_hours_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  quiet_hours_start SMALLINT NOT NULL DEFAULT 22 CHECK (quiet_hours_start BETWEEN 0 AND 23),
  quiet_hours_end SMALLINT NOT NULL DEFAULT 8 CHECK (quiet_hours_end BETWEEN 0 AND 23),
  time_zone TEXT NOT NULL DEFAULT 'UTC' CHECK (char_length(time_zone) BETWEEN 1 AND 64),
  time_zone_source TEXT NOT NULL DEFAULT 'geo_fallback' CHECK (
    time_zone_source IN ('user_override', 'auto_detected', 'connector_metadata', 'geo_fallback')
  ),
  muted_subagents TEXT[] NOT NULL DEFAULT '{}'::text[],
  revision BIGINT NOT NULL DEFAULT 1 CHECK (revision > 0),
  generation UUID NOT NULL DEFAULT gen_random_uuid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS one_user_engagement_state (
  user_id TEXT PRIMARY KEY REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_active_at TIMESTAMPTZ,
  last_active_local_hour SMALLINT CHECK (
    last_active_local_hour IS NULL OR last_active_local_hour BETWEEN 0 AND 23
  ),
  current_streak_days INTEGER NOT NULL DEFAULT 1 CHECK (current_streak_days >= 0),
  touched_subagents TEXT[] NOT NULL DEFAULT '{}'::text[],
  winback_stage TEXT NOT NULL DEFAULT 'active' CHECK (
    winback_stage IN ('active', '24h', '72h', '7d', '14d', '30d')
  ),
  last_winback_sent_at TIMESTAMPTZ,
  last_pitched_subagent TEXT CHECK (
    last_pitched_subagent IS NULL OR char_length(last_pitched_subagent) BETWEEN 1 AND 32
  ),
  last_daypart_slot_date DATE,
  last_daypart_slot_index SMALLINT CHECK (
    last_daypart_slot_index IS NULL OR last_daypart_slot_index BETWEEN 0 AND 11
  ),
  daily_pitched_subagents TEXT[] NOT NULL DEFAULT '{}'::text[],
  daily_slots_sent_count SMALLINT NOT NULL DEFAULT 0 CHECK (daily_slots_sent_count >= 0),
  last_proactive_push_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_one_user_engagement_state_last_active
  ON one_user_engagement_state (last_active_at ASC, user_id);

CREATE INDEX IF NOT EXISTS idx_one_user_engagement_state_winback_stage
  ON one_user_engagement_state (winback_stage, last_active_at ASC);

CREATE TABLE IF NOT EXISTS one_proactive_push_outbox (
  outbox_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT NOT NULL REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
  subagent_key TEXT NOT NULL CHECK (
    subagent_key IN (
      'one', 'connect', 'mail', 'calendar', 'finance', 'location',
      'files', 'memory', 'wallet', 'consent', 'career', 'scheduled',
      'referrals', 'digest'
    )
  ),
  trigger_key TEXT NOT NULL CHECK (char_length(trigger_key) BETWEEN 3 AND 96),
  tier TEXT NOT NULL CHECK (tier IN ('P0', 'P1', 'P2', 'P3', 'P4')),
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('high', 'normal')),
  dedup_key TEXT NOT NULL CHECK (char_length(dedup_key) BETWEEN 1 AND 128),
  deep_link TEXT NOT NULL CHECK (
    (deep_link = '/' OR deep_link LIKE '/?%' OR deep_link LIKE '/one%' OR deep_link LIKE '/ria/%')
    AND deep_link NOT LIKE '%://%'
    AND char_length(deep_link) <= 256
  ),
  title_safe TEXT NOT NULL CHECK (char_length(title_safe) BETWEEN 1 AND 120),
  body_safe TEXT NOT NULL CHECK (char_length(body_safe) BETWEEN 1 AND 240),
  notification_tag TEXT CHECK (
    notification_tag IS NULL OR char_length(notification_tag) BETWEEN 1 AND 64
  ),
  daypart_slot SMALLINT CHECK (daypart_slot IS NULL OR daypart_slot BETWEEN 0 AND 11),
  due_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (
    state IN ('pending', 'sending', 'sent', 'suppressed', 'expired', 'failed')
  ),
  suppress_reason TEXT,
  claim_id UUID,
  claimed_at TIMESTAMPTZ,
  sent_at TIMESTAMPTZ,
  clicked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (expires_at > created_at)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_one_proactive_push_outbox_active_dedup
  ON one_proactive_push_outbox (user_id, dedup_key)
  WHERE state IN ('pending', 'sending', 'sent', 'suppressed');

CREATE INDEX IF NOT EXISTS idx_one_proactive_push_outbox_pending
  ON one_proactive_push_outbox (due_at ASC, outbox_id)
  WHERE state = 'pending';

CREATE INDEX IF NOT EXISTS idx_one_proactive_push_outbox_user_sent
  ON one_proactive_push_outbox (user_id, sent_at DESC)
  WHERE state = 'sent';

CREATE INDEX IF NOT EXISTS idx_one_proactive_push_outbox_dedup_lookup
  ON one_proactive_push_outbox (user_id, dedup_key, sent_at DESC);

CREATE TABLE IF NOT EXISTS one_push_engagement_ledger (
  delivery_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT NOT NULL REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
  outbox_id UUID REFERENCES one_proactive_push_outbox(outbox_id) ON DELETE SET NULL,
  notification_type TEXT NOT NULL CHECK (char_length(notification_type) BETWEEN 1 AND 96),
  subagent_key TEXT NOT NULL CHECK (char_length(subagent_key) BETWEEN 1 AND 32),
  tier TEXT NOT NULL CHECK (tier IN ('P0', 'P1', 'P2', 'P3', 'P4')),
  platform TEXT NOT NULL CHECK (platform IN ('web', 'ios', 'android', 'multi')),
  daypart_slot SMALLINT CHECK (daypart_slot IS NULL OR daypart_slot BETWEEN 0 AND 11),
  dedup_key TEXT CHECK (dedup_key IS NULL OR char_length(dedup_key) BETWEEN 1 AND 128),
  dispatched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  clicked_at TIMESTAMPTZ,
  returned_within_24h BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE INDEX IF NOT EXISTS idx_one_push_engagement_ledger_user_recent
  ON one_push_engagement_ledger (user_id, dispatched_at DESC);

CREATE INDEX IF NOT EXISTS idx_one_push_engagement_ledger_dedup
  ON one_push_engagement_ledger (user_id, dedup_key, dispatched_at DESC)
  WHERE dedup_key IS NOT NULL;

CREATE OR REPLACE FUNCTION public.fence_one_push_notification_preference() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    UPDATE public.one_proactive_push_outbox
       SET state = 'suppressed', suppress_reason = 'preference_deleted', updated_at = NOW()
     WHERE user_id = OLD.user_id AND state IN ('pending', 'sending');
    RETURN OLD;
  END IF;
  IF NEW.proactive_opt_in_at IS NULL THEN
    UPDATE public.one_proactive_push_outbox
       SET state = 'suppressed', suppress_reason = 'proactive_opt_in_required', updated_at = NOW()
     WHERE user_id = NEW.user_id
       AND state IN ('pending', 'sending')
       AND (
         trigger_key LIKE 'habit.%'
         OR trigger_key LIKE 'winback.%'
         OR trigger_key LIKE 'checkpoint.%'
         OR trigger_key LIKE 'lifecycle.%'
       );
  END IF;
  IF NOT NEW.daily_brief_enabled THEN
    UPDATE public.one_proactive_push_outbox
       SET state = 'suppressed', suppress_reason = 'daily_brief_disabled', updated_at = NOW()
     WHERE user_id = NEW.user_id
       AND state IN ('pending', 'sending')
       AND trigger_key LIKE 'habit.%';
  END IF;
  IF NOT NEW.nudges_and_unfinished_work_enabled THEN
    UPDATE public.one_proactive_push_outbox
       SET state = 'suppressed', suppress_reason = 'nudges_disabled', updated_at = NOW()
     WHERE user_id = NEW.user_id
       AND state IN ('pending', 'sending')
       AND (trigger_key LIKE 'winback.%' OR trigger_key LIKE 'checkpoint.%' OR trigger_key LIKE 'lifecycle.%');
  END IF;
  IF NOT NEW.agent_activity_enabled THEN
    UPDATE public.one_proactive_push_outbox
       SET state = 'suppressed', suppress_reason = 'agent_activity_disabled', updated_at = NOW()
     WHERE user_id = NEW.user_id
       AND state IN ('pending', 'sending')
       AND trigger_key LIKE 'calendar.%';
  END IF;
  IF array_length(NEW.muted_subagents, 1) IS NOT NULL THEN
    UPDATE public.one_proactive_push_outbox
       SET state = 'suppressed', suppress_reason = 'subagent_muted', updated_at = NOW()
     WHERE user_id = NEW.user_id
       AND state IN ('pending', 'sending')
       AND subagent_key = ANY(NEW.muted_subagents);
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS one_push_notification_preference_fence ON one_push_notification_preferences;
CREATE TRIGGER one_push_notification_preference_fence
  AFTER UPDATE OR DELETE ON one_push_notification_preferences
  FOR EACH ROW EXECUTE FUNCTION public.fence_one_push_notification_preference();

ALTER TABLE one_push_notification_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE one_user_engagement_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE one_proactive_push_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE one_push_engagement_ledger ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON one_push_notification_preferences,
              one_user_engagement_state,
              one_proactive_push_outbox,
              one_push_engagement_ledger FROM PUBLIC;

DO $$
DECLARE
  role_name TEXT;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format(
        'REVOKE ALL ON one_push_notification_preferences, one_user_engagement_state, one_proactive_push_outbox, one_push_engagement_ledger FROM %I',
        role_name
      );
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      one_push_notification_preferences,
      one_user_engagement_state,
      one_proactive_push_outbox,
      one_push_engagement_ledger
    TO service_role;
  END IF;
  PERFORM public.install_account_deletion_write_guards();
END $$;

COMMENT ON TABLE one_push_notification_preferences IS
  'Per-owner omnichannel push notification preferences, quiet hours, canonical IANA timezone and source priority, and muted subagents. Zero PII.';
COMMENT ON TABLE one_user_engagement_state IS
  'Durable per-owner engagement and inactivity win-back state (active -> 24h -> 72h -> 7d -> 14d -> 30d) plus daily 6-slot daypart anti-repeat state. Zero PII.';
COMMENT ON TABLE one_proactive_push_outbox IS
  'Atomic claim-before-send outbox for proactive daypart briefs, unfinished-work checkpoints, and win-back pushes with collapse-tag support and dedup. Zero PII.';
COMMENT ON TABLE one_push_engagement_ledger IS
  'Zero-PII push delivery, tap, and 24-hour return attribution ledger for closed-loop retention governance and Push->Email de-confliction.';
