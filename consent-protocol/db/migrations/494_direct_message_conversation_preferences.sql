-- Owner-private Messages organization and notification preferences.
-- Metadata only; defaults preserve existing inbox and delivery behavior.
CREATE TABLE IF NOT EXISTS public.direct_message_conversation_preferences (
  user_id TEXT NOT NULL REFERENCES public.actor_profiles(user_id) ON DELETE CASCADE,
  conversation_id UUID NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  muted BOOLEAN NOT NULL DEFAULT FALSE,
  favorite BOOLEAN NOT NULL DEFAULT FALSE,
  pinned_at TIMESTAMPTZ CHECK (pinned_at IS NULL OR isfinite(pinned_at)),
  archived_at TIMESTAMPTZ CHECK (archived_at IS NULL OR isfinite(archived_at)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp() CHECK (isfinite(created_at)),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp() CHECK (isfinite(updated_at)),
  PRIMARY KEY (user_id, conversation_id)
);
CREATE INDEX IF NOT EXISTS idx_direct_message_preferences_conversation
  ON public.direct_message_conversation_preferences(conversation_id);

CREATE OR REPLACE FUNCTION public.guard_direct_message_preferences()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (
    NEW.user_id IS DISTINCT FROM OLD.user_id
    OR NEW.conversation_id IS DISTINCT FROM OLD.conversation_id
  ) THEN
    RAISE EXCEPTION 'direct_message_preference_identity_immutable' USING ERRCODE='23514';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.conversations c
    WHERE c.id=NEW.conversation_id
      AND NEW.user_id IN (c.participant_a_user_id,c.participant_b_user_id)
  ) THEN
    RAISE EXCEPTION 'direct_message_preference_requires_participant' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_direct_message_preferences_participant
  ON public.direct_message_conversation_preferences;
CREATE TRIGGER trg_direct_message_preferences_participant
  BEFORE INSERT OR UPDATE ON public.direct_message_conversation_preferences
  FOR EACH ROW EXECUTE FUNCTION public.guard_direct_message_preferences();

-- Match the existing direct-message table-owner runtime boundary. Browser
-- roles have neither grants nor policies. Do not FORCE RLS on this rollout.
ALTER TABLE public.direct_message_conversation_preferences ENABLE ROW LEVEL SECURITY;
DO $$ DECLARE item RECORD; role_name TEXT; BEGIN
  FOR item IN SELECT polname FROM pg_policy
    WHERE polrelid='public.direct_message_conversation_preferences'::regclass LOOP
    EXECUTE format('DROP POLICY %I ON public.direct_message_conversation_preferences', item.polname);
  END LOOP;
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated'] LOOP
    IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=role_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.direct_message_conversation_preferences FROM %I',role_name);
    END IF;
  END LOOP;
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
    GRANT SELECT,INSERT,UPDATE,DELETE ON public.direct_message_conversation_preferences TO service_role;
    GRANT EXECUTE ON FUNCTION public.guard_direct_message_preferences() TO service_role;
  END IF;
END $$;
REVOKE ALL ON TABLE public.direct_message_conversation_preferences FROM PUBLIC;
REVOKE ALL ON FUNCTION public.guard_direct_message_preferences() FROM PUBLIC;
SELECT public.install_account_deletion_write_guards();

COMMENT ON TABLE public.direct_message_conversation_preferences IS
  'Participant-owned mute, favorite, pin and archive metadata. At most two rows per conversation; no message contents, names, keys or grants. Disconnect preserves history and preferences. Actor and conversation deletion cascade; tombstone write guards remain authoritative.';
