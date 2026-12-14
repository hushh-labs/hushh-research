-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
--
-- Migration 484: Enforce strict opt-in 4-tier Email vs Push preferences.
--
-- Additive forward migration on top of applied migration 479:
-- - Changes one_lifecycle_email_preferences.enabled DEFAULT from TRUE to FALSE.
-- - Adds explicit Tier 3 (action_reminders_enabled) and Tier 4
--   (nudges_and_guides_enabled) opt-in columns, both strictly DEFAULT FALSE.
-- - Drops implicit 'UTC' default on time_zone so quiet hours can ONLY run
--   when quiet_hours_enabled = TRUE with an explicit valid local IANA zone.
-- - Resets previously auto-enrolled rows (where neither explicit category
--   flag is TRUE) to enabled = FALSE and suppresses queued pending rows so
--   non-opted-in users receive zero Tier 3/4 emails immediately on upgrade.
-- - Updates the preference fence trigger so disabling Tier 3, Tier 4, or all
--   reminders immediately suppresses matching pending outbox rows in the same
--   transaction.

ALTER TABLE public.one_lifecycle_email_preferences
  ALTER COLUMN enabled SET DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS action_reminders_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS nudges_and_guides_enabled BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE public.one_lifecycle_email_preferences
  ALTER COLUMN time_zone DROP NOT NULL,
  ALTER COLUMN time_zone DROP DEFAULT;

ALTER TABLE public.one_lifecycle_email_preferences
  DROP CONSTRAINT IF EXISTS one_lifecycle_email_preferences_time_zone_check;

ALTER TABLE public.one_lifecycle_email_preferences
  ADD CONSTRAINT one_lifecycle_email_preferences_time_zone_check
  CHECK (time_zone IS NULL OR char_length(time_zone) BETWEEN 1 AND 64);

-- Clear any legacy auto-enrolled rows that have not explicitly opted into
-- Tier 3 or Tier 4 under the strict opt-in 4-tier policy.
UPDATE public.one_lifecycle_email_preferences
   SET enabled = FALSE,
       quiet_hours_enabled = FALSE,
       time_zone = CASE WHEN quiet_hours_enabled THEN time_zone ELSE NULL END,
       revision = revision + 1,
       updated_at = NOW()
 WHERE NOT action_reminders_enabled
   AND NOT nudges_and_guides_enabled
   AND (enabled OR quiet_hours_enabled OR time_zone = 'UTC');

UPDATE public.one_lifecycle_email_outbox o
   SET status = 'suppressed',
       suppress_reason = 'strict_optin_reset',
       updated_at = NOW()
 WHERE o.status = 'pending'
   AND NOT EXISTS (
     SELECT 1
       FROM public.one_lifecycle_email_preferences p
      WHERE p.user_id = o.owner_user_id
        AND NOT p.delivery_blocked
        AND (p.action_reminders_enabled OR p.nudges_and_guides_enabled)
   );

CREATE OR REPLACE FUNCTION public.fence_one_lifecycle_email_preference() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    UPDATE public.one_lifecycle_email_outbox
       SET status = 'suppressed', suppress_reason = 'preference_deleted', updated_at = NOW()
     WHERE owner_user_id = OLD.user_id AND status = 'pending';
    RETURN OLD;
  END IF;

  IF NEW.delivery_blocked OR (NOT NEW.enabled AND NOT NEW.action_reminders_enabled AND NOT NEW.nudges_and_guides_enabled) THEN
    UPDATE public.one_lifecycle_email_outbox
       SET status = 'suppressed',
           suppress_reason = CASE WHEN NEW.delivery_blocked THEN 'delivery_blocked' ELSE 'opted_out' END,
           updated_at = NOW()
     WHERE owner_user_id = NEW.user_id AND status = 'pending';
    RETURN NEW;
  END IF;

  IF NOT NEW.action_reminders_enabled THEN
    UPDATE public.one_lifecycle_email_outbox
       SET status = 'suppressed',
           suppress_reason = 'tier3_opted_out',
           updated_at = NOW()
     WHERE owner_user_id = NEW.user_id
       AND status = 'pending'
       AND trigger_key IN (
         'location.access_request_pending',
         'location.circle_invite_pending',
         'files.share_request_pending',
         'files.query_request_pending',
         'consent.scope_proposal_pending',
         'consent.answer_request_pending',
         'connect.advisor_review_pending',
         'wallet.card_request_pending',
         'calendar.hold_expiring'
       );
  END IF;

  IF NOT NEW.nudges_and_guides_enabled THEN
    UPDATE public.one_lifecycle_email_outbox
       SET status = 'suppressed',
           suppress_reason = 'tier4_opted_out',
           updated_at = NOW()
     WHERE owner_user_id = NEW.user_id
       AND status = 'pending'
       AND (
         trigger_key IN (
           'location.checkin_expired',
           'location.share_checkin_expired',
           'location.share_expired_recipient'
         )
         OR trigger_key LIKE 'checkpoint.%'
       );
  END IF;

  IF array_length(NEW.muted_subagents, 1) IS NOT NULL THEN
    UPDATE public.one_lifecycle_email_outbox
       SET status = 'suppressed', suppress_reason = 'subagent_muted', updated_at = NOW()
     WHERE owner_user_id = NEW.user_id
       AND status = 'pending'
       AND subagent_key = ANY(NEW.muted_subagents);
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS one_lifecycle_email_preference_fence ON public.one_lifecycle_email_preferences;
CREATE TRIGGER one_lifecycle_email_preference_fence
  AFTER UPDATE OR DELETE ON public.one_lifecycle_email_preferences
  FOR EACH ROW EXECUTE FUNCTION public.fence_one_lifecycle_email_preference();

DO $$
BEGIN
  PERFORM public.install_account_deletion_write_guards();
END $$;

COMMENT ON TABLE public.one_lifecycle_email_preferences IS
  'Strict opt-in (default OFF) per-owner preference for Tier 3 action/request reminders, Tier 4 post-visit/workflow nudges & discovery guides, and user-local quiet hours.';
