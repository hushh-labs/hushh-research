-- Roll application behavior back without deleting retained owner choices.
DO $$ BEGIN
  IF to_regclass('public.direct_message_conversation_preferences') IS NOT NULL THEN
    IF EXISTS(SELECT 1 FROM public.direct_message_conversation_preferences) THEN
      RAISE EXCEPTION 'direct_message_preferences_contain_state_retain_table';
    END IF;
  END IF;
END $$;
DROP TABLE IF EXISTS public.direct_message_conversation_preferences;
DROP FUNCTION IF EXISTS public.guard_direct_message_preferences();
