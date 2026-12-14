BEGIN;
DO $$ BEGIN
  IF to_regclass('public.direct_message_recipient_keys') IS NOT NULL THEN
    LOCK TABLE public.direct_message_recipient_keys IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT 1 FROM public.direct_message_recipient_keys LIMIT 1) THEN
      RAISE EXCEPTION 'PEOPLE_KEYS_IN_USE: preserve encrypted recovery records';
    END IF;
  END IF;
END $$;
DROP TABLE IF EXISTS public.direct_message_recipient_keys;
DROP FUNCTION IF EXISTS public.guard_direct_message_recipient_key_write();
COMMIT;
