-- Purpose-specific, vault-encrypted account keys for People message recovery.
-- Calling admission and legacy message custody are unchanged by this migration.

CREATE TABLE IF NOT EXISTS public.direct_message_recipient_keys (
  user_id TEXT NOT NULL REFERENCES public.actor_profiles(user_id) ON DELETE CASCADE,
  key_id UUID NOT NULL,
  public_key_jwk JSONB NOT NULL,
  encrypted_private_key JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  rotated_at TIMESTAMPTZ,
  PRIMARY KEY (user_id, key_id),
  CONSTRAINT direct_message_recipient_key_public CHECK ((
    jsonb_typeof(public_key_jwk) = 'object'
    AND public_key_jwk - ARRAY['kty','crv','x','y'] = '{}'::jsonb
    AND public_key_jwk->>'kty' = 'EC' AND public_key_jwk->>'crv' = 'P-256'
    AND public_key_jwk->>'x' ~ '^[A-Za-z0-9_-]{43}$'
    AND public_key_jwk->>'y' ~ '^[A-Za-z0-9_-]{43}$'
    AND jsonb_typeof(public_key_jwk->'x') = 'string'
    AND jsonb_typeof(public_key_jwk->'y') = 'string'
    AND public_key_jwk ?& ARRAY['kty','crv','x','y']
  ) IS TRUE),
  CONSTRAINT direct_message_recipient_key_backup CHECK ((
    jsonb_typeof(encrypted_private_key) = 'object'
    AND encrypted_private_key - ARRAY['algorithm','encoding','ciphertext','iv','tag'] = '{}'::jsonb
    AND encrypted_private_key ?& ARRAY['algorithm','encoding','ciphertext','iv','tag']
    AND encrypted_private_key->>'algorithm' = 'aes-256-gcm'
    AND encrypted_private_key->>'encoding' = 'base64'
    AND encrypted_private_key->>'ciphertext' ~ '^[A-Za-z0-9+/]+={0,2}$'
    AND length(encrypted_private_key->>'ciphertext') BETWEEN 4 AND 12000
    AND encrypted_private_key->>'iv' ~ '^[A-Za-z0-9+/]{16}$'
    AND encrypted_private_key->>'tag' ~ '^[A-Za-z0-9+/]{22}==$'
    AND jsonb_typeof(encrypted_private_key->'ciphertext') = 'string'
    AND jsonb_typeof(encrypted_private_key->'iv') = 'string'
    AND jsonb_typeof(encrypted_private_key->'tag') = 'string'
    AND octet_length(encrypted_private_key::text) <= 16000
  ) IS TRUE),
  CONSTRAINT direct_message_recipient_key_lifecycle CHECK ((
    (status = 'active' AND rotated_at IS NULL)
    OR (status = 'rotated' AND rotated_at >= created_at)
  ) IS TRUE)
);

CREATE UNIQUE INDEX IF NOT EXISTS direct_message_recipient_key_active_owner
  ON public.direct_message_recipient_keys(user_id) WHERE status = 'active';

CREATE OR REPLACE FUNCTION public.guard_direct_message_recipient_key_write()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'active' OR NEW.rotated_at IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'PEOPLE_KEY_INITIAL_STATE_INVALID';
    END IF;
  ELSE
    IF NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.key_id IS DISTINCT FROM OLD.key_id
       OR NEW.public_key_jwk IS DISTINCT FROM OLD.public_key_jwk
       OR NEW.encrypted_private_key IS DISTINCT FROM OLD.encrypted_private_key
       OR NEW.created_at IS DISTINCT FROM OLD.created_at
       OR OLD.status <> 'active' OR NEW.status <> 'rotated'
       OR NEW.rotated_at IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'PEOPLE_KEY_IMMUTABLE';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_direct_message_recipient_key_guard ON public.direct_message_recipient_keys;
CREATE TRIGGER trg_direct_message_recipient_key_guard
  BEFORE INSERT OR UPDATE ON public.direct_message_recipient_keys
  FOR EACH ROW EXECUTE FUNCTION public.guard_direct_message_recipient_key_write();

ALTER TABLE public.direct_message_recipient_keys ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public'
                 AND tablename = 'direct_message_recipient_keys'
                 AND policyname = 'direct_message_recipient_keys_deny_all') THEN
    CREATE POLICY direct_message_recipient_keys_deny_all ON public.direct_message_recipient_keys
      USING (false) WITH CHECK (false);
  END IF;
END $$;
REVOKE ALL ON public.direct_message_recipient_keys FROM PUBLIC;
REVOKE ALL ON FUNCTION public.guard_direct_message_recipient_key_write() FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public.direct_message_recipient_keys FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON public.direct_message_recipient_keys FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT SELECT, INSERT, DELETE ON public.direct_message_recipient_keys TO service_role;
    GRANT UPDATE(status, rotated_at) ON public.direct_message_recipient_keys TO service_role;
    GRANT EXECUTE ON FUNCTION public.guard_direct_message_recipient_key_write() TO service_role;
  END IF;
END $$;
DO $$ BEGIN
  IF to_regprocedure('public.install_account_deletion_write_guards()') IS NOT NULL THEN
    PERFORM public.install_account_deletion_write_guards();
  END IF;
END $$;
