-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
--
-- Migration 476: Context-aware Lifecycle & Unfinished-Work Reminder Emails.
--
-- Privacy & anti-spam invariants:
-- - Zero raw email addresses, GPS coordinates, street addresses, balances,
--   resume text, email bodies, or secret values are ever persisted here.
-- - Hard subagent allowlist excludes Message Agent and Feed notifications at
--   the SQL constraint level.
-- - Atomic claim-before-send outbox prevents duplicate sends on crash/replay.
-- - Opt-out, reset, and account-deletion triggers suppress/erase rows immediately.

CREATE TABLE IF NOT EXISTS one_lifecycle_email_preferences (
  user_id TEXT PRIMARY KEY REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
  user_hash TEXT GENERATED ALWAYS AS ('sha256:' || encode(digest(user_id, 'sha256'), 'hex')) STORED UNIQUE,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  quiet_hours_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  time_zone TEXT NOT NULL DEFAULT 'UTC' CHECK (char_length(time_zone) BETWEEN 1 AND 64),
  muted_subagents TEXT[] NOT NULL DEFAULT '{}'::text[],
  revision BIGINT NOT NULL DEFAULT 1 CHECK (revision > 0),
  generation UUID NOT NULL DEFAULT gen_random_uuid(),
  email_hash CHAR(64) CHECK (email_hash IS NULL OR email_hash ~ '^[0-9a-f]{64}$'),
  delivery_blocked BOOLEAN NOT NULL DEFAULT FALSE,
  chosen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS one_workflow_resume_checkpoints (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id TEXT NOT NULL REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
  subagent_key TEXT NOT NULL CHECK (
    subagent_key IN (
      'location', 'mail', 'calendar', 'finance', 'files',
      'consent', 'connect', 'wallet', 'memory', 'career'
    )
  ),
  workflow_kind TEXT NOT NULL CHECK (char_length(workflow_kind) BETWEEN 3 AND 96),
  entity_ref TEXT NOT NULL CHECK (char_length(entity_ref) BETWEEN 1 AND 128),
  resume_path TEXT NOT NULL CHECK (
    (resume_path LIKE '/one%' OR resume_path LIKE '/ria/%')
    AND resume_path NOT LIKE '%://%'
    AND char_length(resume_path) <= 256
  ),
  metadata_safe JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata_safe) = 'object'),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  remind_after TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  completed_at TIMESTAMPTZ,
  dismissed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (owner_user_id, subagent_key, workflow_kind, entity_ref),
  CHECK (expires_at > started_at)
);

CREATE INDEX IF NOT EXISTS idx_one_workflow_resume_checkpoints_due
  ON one_workflow_resume_checkpoints (remind_after, id)
  WHERE completed_at IS NULL AND dismissed_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_one_workflow_resume_checkpoints_owner
  ON one_workflow_resume_checkpoints (owner_user_id, subagent_key, updated_at DESC);

CREATE TABLE IF NOT EXISTS one_lifecycle_email_outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id TEXT NOT NULL REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
  subagent_key TEXT NOT NULL CHECK (
    subagent_key IN (
      'location', 'mail', 'calendar', 'finance', 'files',
      'consent', 'connect', 'wallet', 'memory', 'career', 'digest'
    )
  ),
  trigger_key TEXT NOT NULL CHECK (char_length(trigger_key) BETWEEN 3 AND 96),
  entity_id TEXT NOT NULL CHECK (char_length(entity_id) BETWEEN 1 AND 128),
  entity_revision INTEGER NOT NULL DEFAULT 1 CHECK (entity_revision > 0),
  dedup_key CHAR(64) NOT NULL CHECK (dedup_key ~ '^[0-9a-f]{64}$'),
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('urgent', 'normal')),
  due_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  resume_path TEXT NOT NULL CHECK (
    (resume_path LIKE '/one%' OR resume_path LIKE '/ria/%')
    AND resume_path NOT LIKE '%://%'
    AND char_length(resume_path) <= 256
  ),
  payload_safe JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload_safe) = 'object'),
  permission_generation UUID,
  permission_revision BIGINT,
  recipient_hash CHAR(64) CHECK (recipient_hash IS NULL OR recipient_hash ~ '^[0-9a-f]{64}$'),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'sending', 'accepted', 'uncertain', 'suppressed')
  ),
  suppress_reason TEXT,
  claim_id UUID,
  claimed_at TIMESTAMPTZ,
  provider_id TEXT CHECK (
    provider_id IS NULL
    OR (char_length(provider_id) BETWEEN 1 AND 256 AND provider_id ~ '^[A-Za-z0-9_.:-]+$')
  ),
  accepted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (owner_user_id, dedup_key),
  CHECK (
    status NOT IN ('sending', 'accepted', 'uncertain')
    OR (claim_id IS NOT NULL AND claimed_at IS NOT NULL)
  ),
  CHECK (status <> 'accepted' OR (provider_id IS NOT NULL AND accepted_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_one_lifecycle_email_outbox_pending
  ON one_lifecycle_email_outbox (due_at, id)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_one_lifecycle_email_outbox_unsettled
  ON one_lifecycle_email_outbox (claimed_at, id)
  WHERE status = 'sending';

CREATE INDEX IF NOT EXISTS idx_one_lifecycle_email_outbox_budget
  ON one_lifecycle_email_outbox (owner_user_id, accepted_at DESC)
  WHERE status = 'accepted';

CREATE INDEX IF NOT EXISTS idx_one_lifecycle_email_outbox_subagent_cooldown
  ON one_lifecycle_email_outbox (owner_user_id, subagent_key, accepted_at DESC)
  WHERE status = 'accepted';

CREATE OR REPLACE FUNCTION public.fence_one_lifecycle_email_preference() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    UPDATE public.one_lifecycle_email_outbox
       SET status = 'suppressed', suppress_reason = 'preference_deleted', updated_at = NOW()
     WHERE owner_user_id = OLD.user_id AND status = 'pending';
    RETURN OLD;
  END IF;
  IF NOT NEW.enabled OR NEW.delivery_blocked THEN
    UPDATE public.one_lifecycle_email_outbox
       SET status = 'suppressed',
           suppress_reason = CASE WHEN NEW.delivery_blocked THEN 'delivery_blocked' ELSE 'opted_out' END,
           updated_at = NOW()
     WHERE owner_user_id = NEW.user_id AND status = 'pending';
  ELSIF array_length(NEW.muted_subagents, 1) IS NOT NULL THEN
    UPDATE public.one_lifecycle_email_outbox
       SET status = 'suppressed', suppress_reason = 'subagent_muted', updated_at = NOW()
     WHERE owner_user_id = NEW.user_id
       AND status = 'pending'
       AND subagent_key = ANY(NEW.muted_subagents);
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS one_lifecycle_email_preference_fence ON one_lifecycle_email_preferences;
CREATE TRIGGER one_lifecycle_email_preference_fence
  AFTER UPDATE OR DELETE ON one_lifecycle_email_preferences
  FOR EACH ROW EXECUTE FUNCTION public.fence_one_lifecycle_email_preference();

CREATE OR REPLACE FUNCTION public.sync_marketing_optout_to_lifecycle_reminders() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT NEW.enabled THEN
    UPDATE public.one_lifecycle_email_preferences
       SET enabled = FALSE, revision = revision + 1, chosen_at = NOW(), updated_at = NOW()
     WHERE user_id = NEW.user_id AND enabled;
    UPDATE public.one_lifecycle_email_outbox
       SET status = 'suppressed', suppress_reason = 'global_opted_out', updated_at = NOW()
     WHERE owner_user_id = NEW.user_id AND status = 'pending';
  ELSIF TG_OP = 'UPDATE' AND NOT OLD.enabled AND NEW.enabled THEN
    UPDATE public.one_lifecycle_email_preferences
       SET enabled = TRUE,
           revision = revision + 1,
           generation = gen_random_uuid(),
           chosen_at = NOW(),
           updated_at = NOW()
     WHERE user_id = NEW.user_id AND NOT enabled AND NOT delivery_blocked;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS one_marketing_optout_lifecycle_fence ON one_marketing_preferences;
CREATE TRIGGER one_marketing_optout_lifecycle_fence
  AFTER INSERT OR UPDATE OF enabled ON one_marketing_preferences
  FOR EACH ROW EXECUTE FUNCTION public.sync_marketing_optout_to_lifecycle_reminders();

CREATE OR REPLACE FUNCTION public.reset_one_lifecycle_email_state() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.generation IS DISTINCT FROM OLD.generation THEN
    DELETE FROM public.one_lifecycle_email_outbox WHERE owner_user_id = NEW.user_id;
    DELETE FROM public.one_workflow_resume_checkpoints WHERE owner_user_id = NEW.user_id;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS one_lifecycle_email_reset ON one_product_activity_epochs;
CREATE TRIGGER one_lifecycle_email_reset
  AFTER UPDATE OF generation ON one_product_activity_epochs
  FOR EACH ROW EXECUTE FUNCTION public.reset_one_lifecycle_email_state();

CREATE OR REPLACE FUNCTION public.erase_one_lifecycle_email_state() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.cleanup_intent_kind = 'phone_orphan' THEN
    RETURN NEW;
  END IF;
  DELETE FROM public.one_lifecycle_email_outbox
   WHERE ('sha256:' || encode(digest(owner_user_id, 'sha256'), 'hex')) = NEW.user_id_hash;
  DELETE FROM public.one_workflow_resume_checkpoints
   WHERE ('sha256:' || encode(digest(owner_user_id, 'sha256'), 'hex')) = NEW.user_id_hash;
  DELETE FROM public.one_lifecycle_email_preferences WHERE user_hash = NEW.user_id_hash;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS one_lifecycle_email_erasure ON account_deletion_tombstones;
CREATE TRIGGER one_lifecycle_email_erasure
  AFTER INSERT ON account_deletion_tombstones
  FOR EACH ROW EXECUTE FUNCTION public.erase_one_lifecycle_email_state();

ALTER TABLE one_lifecycle_email_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE one_workflow_resume_checkpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE one_lifecycle_email_outbox ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON one_lifecycle_email_preferences,
              one_workflow_resume_checkpoints,
              one_lifecycle_email_outbox FROM PUBLIC;

DO $$
DECLARE
  role_name TEXT;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format(
        'REVOKE ALL ON one_lifecycle_email_preferences, one_workflow_resume_checkpoints, one_lifecycle_email_outbox FROM %I',
        role_name
      );
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      one_lifecycle_email_preferences,
      one_workflow_resume_checkpoints,
      one_lifecycle_email_outbox
    TO service_role;
  END IF;
  PERFORM public.install_account_deletion_write_guards();
END $$;

COMMENT ON TABLE one_lifecycle_email_preferences IS
  'Per-owner preference for context-aware action and expiry reminder emails (default ON, separate from marketing digests, synced with global opt-out).';
COMMENT ON TABLE one_workflow_resume_checkpoints IS
  'Zero-PII client-reported incomplete-work checkpoints for Tier-B vault-private subagent workflows (never stores draft prose, balances, or coordinates).';
COMMENT ON TABLE one_lifecycle_email_outbox IS
  'Atomic claim-before-send outbox for lifecycle and unfinished-work reminder emails with deterministic entity dedup and hard exclusion of messages/feed.';
