-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- Rollback for migration 484: Restore 479 columns/defaults on one_lifecycle_email_preferences.

UPDATE public.one_lifecycle_email_preferences
   SET time_zone = 'UTC'
 WHERE time_zone IS NULL;

ALTER TABLE public.one_lifecycle_email_preferences
  DROP CONSTRAINT IF EXISTS one_lifecycle_email_preferences_time_zone_check;

ALTER TABLE public.one_lifecycle_email_preferences
  ALTER COLUMN time_zone SET DEFAULT 'UTC',
  ALTER COLUMN time_zone SET NOT NULL;

ALTER TABLE public.one_lifecycle_email_preferences
  ADD CONSTRAINT one_lifecycle_email_preferences_time_zone_check
  CHECK (char_length(time_zone) BETWEEN 1 AND 64);

ALTER TABLE public.one_lifecycle_email_preferences
  DROP COLUMN IF EXISTS nudges_and_guides_enabled,
  DROP COLUMN IF EXISTS action_reminders_enabled,
  ALTER COLUMN enabled SET DEFAULT TRUE;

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

DROP TRIGGER IF EXISTS one_lifecycle_email_preference_fence ON public.one_lifecycle_email_preferences;
CREATE TRIGGER one_lifecycle_email_preference_fence
  AFTER UPDATE OR DELETE ON public.one_lifecycle_email_preferences
  FOR EACH ROW EXECUTE FUNCTION public.fence_one_lifecycle_email_preference();
