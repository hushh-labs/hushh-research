-- UAT-only, owner-opted-in private Mail witness. No mail body or OAuth secret.
CREATE TABLE IF NOT EXISTS one_referral_mail_witness_optins (
  user_id TEXT PRIMARY KEY REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
  environment TEXT NOT NULL DEFAULT 'uat' CHECK (environment='uat'),
  witness_email TEXT NOT NULL CHECK (witness_email = 'hussh-sentinel-vertex@hushh-pda-uat.iam.gserviceaccount.com'),
  witness_public_key TEXT NOT NULL CHECK (length(witness_public_key) BETWEEN 40 AND 256),
  witness_key_id TEXT NOT NULL CHECK (witness_key_id ~ '^[a-f0-9]{64}$'),
  lease_id TEXT NOT NULL CHECK (length(lease_id) BETWEEN 1 AND 128),
  placement_epoch BIGINT NOT NULL CHECK (placement_epoch>=0),
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  expires_at TIMESTAMPTZ NOT NULL CHECK (expires_at>granted_at AND expires_at<=granted_at+INTERVAL '30 minutes'),
  revoked_at TIMESTAMPTZ,
  CHECK (NOT enabled OR revoked_at IS NULL)
);

CREATE TABLE IF NOT EXISTS one_referral_mail_witness_operations (
  operation_id UUID PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
  proposal_id TEXT NOT NULL CHECK (proposal_id ~ '^gmod_[A-Za-z0-9_-]{16,64}$'),
  intent JSONB NOT NULL CHECK (jsonb_typeof(intent)='object'),
  state TEXT NOT NULL DEFAULT 'prepared' CHECK (state IN ('prepared','dispatching','accepted','failed','uncertain','cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  expires_at TIMESTAMPTZ NOT NULL,
  dispatched_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  message_id TEXT CHECK (message_id IS NULL OR (length(message_id) BETWEEN 1 AND 256 AND message_id !~ '[^A-Za-z0-9_-]')),
  effect_key TEXT CHECK (effect_key IS NULL OR effect_key ~ '^gmail-effect:[a-f0-9]{64}:[a-f0-9]{64}$'),
  witness_email TEXT,
  UNIQUE(user_id,proposal_id),
  CHECK (state<>'accepted' OR (dispatched_at IS NOT NULL AND completed_at IS NOT NULL AND completed_at>=dispatched_at AND message_id IS NOT NULL AND effect_key IS NOT NULL)),
  CHECK (intent->>'owner_id'=user_id AND intent->>'operation_id'=operation_id::TEXT AND intent->>'proposal_id'=proposal_id)
);
CREATE INDEX IF NOT EXISTS one_referral_mail_witness_pending
  ON one_referral_mail_witness_operations(user_id,expires_at) WHERE state IN ('prepared','dispatching');

REVOKE ALL ON one_referral_mail_witness_optins,one_referral_mail_witness_operations FROM PUBLIC;
ALTER TABLE one_referral_mail_witness_optins ENABLE ROW LEVEL SECURITY;
ALTER TABLE one_referral_mail_witness_operations ENABLE ROW LEVEL SECURITY;
DO $$ DECLARE role_name TEXT; BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated'] LOOP
    IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=role_name) THEN
      EXECUTE format('REVOKE ALL ON one_referral_mail_witness_optins,one_referral_mail_witness_operations FROM %I',role_name);
    END IF;
  END LOOP;
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
    GRANT SELECT,UPDATE ON one_referral_mail_witness_optins TO service_role;
    GRANT SELECT,INSERT,UPDATE ON one_referral_mail_witness_operations TO service_role;
  END IF;
  IF to_regprocedure('install_account_deletion_write_guards()') IS NOT NULL THEN
    PERFORM install_account_deletion_write_guards();
  END IF;
END $$;

-- New shared sends and the independent private executor use one physical-effect
-- identity. Previously awarded action identities remain immutable and untouched.
ALTER TABLE gmail_owner_send_actions ADD COLUMN IF NOT EXISTS referral_account_subject TEXT;
CREATE OR REPLACE FUNCTION one_referral_gmail_effect_key(account_subject TEXT,message_id TEXT)
RETURNS TEXT LANGUAGE SQL IMMUTABLE STRICT AS $$
  SELECT 'gmail-effect:'||encode(sha256(convert_to(account_subject,'UTF8')),'hex')||':'||encode(sha256(convert_to(message_id,'UTF8')),'hex')
$$;
REVOKE ALL ON FUNCTION one_referral_gmail_effect_key(TEXT,TEXT) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
    GRANT EXECUTE ON FUNCTION one_referral_gmail_effect_key(TEXT,TEXT) TO service_role;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION one_referral_mail_completion() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.state='sent' AND OLD.state='sending' AND NEW.sent_at IS NOT NULL
     AND NULLIF(btrim(NEW.gmail_message_id),'') IS NOT NULL
     AND EXISTS(SELECT 1 FROM actor_profiles WHERE user_id=NEW.user_id)
     AND NOT EXISTS(SELECT 1 FROM account_deletion_tombstones WHERE
       user_id_hash='sha256:'||encode(sha256(convert_to(NEW.user_id,'UTF8')),'hex')) THEN
    INSERT INTO one_referral_completions(user_id,source_kind,source_key,completed_at)
      VALUES(NEW.user_id,'gmail_send',
        CASE WHEN NULLIF(NEW.referral_account_subject,'') IS NOT NULL
          THEN one_referral_gmail_effect_key(NEW.referral_account_subject,NEW.gmail_message_id)
          ELSE NEW.action_id END,NEW.sent_at)
      ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

-- Terminal witness results cannot be replaced or deleted as a retry shortcut.
CREATE OR REPLACE FUNCTION one_referral_mail_witness_immutable() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP='DELETE' AND (NOT EXISTS(SELECT 1 FROM actor_profiles WHERE user_id=OLD.user_id)
    OR EXISTS(SELECT 1 FROM account_deletion_tombstones WHERE user_id_hash='sha256:'||encode(sha256(convert_to(OLD.user_id,'UTF8')),'hex'))) THEN RETURN OLD; END IF;
  IF OLD.state='accepted' AND (TG_OP='DELETE' OR NEW IS DISTINCT FROM OLD) THEN
    RAISE EXCEPTION 'accepted Mail witness receipts are immutable';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  IF NEW.intent IS DISTINCT FROM OLD.intent OR NEW.user_id<>OLD.user_id OR NEW.operation_id<>OLD.operation_id
     OR NEW.proposal_id<>OLD.proposal_id OR NEW.created_at<>OLD.created_at OR NEW.expires_at<>OLD.expires_at THEN
    RAISE EXCEPTION 'Mail witness operation identity is immutable';
  END IF;
  IF NEW.state<>OLD.state AND NOT (
    (OLD.state='prepared' AND NEW.state IN ('dispatching','cancelled')) OR
    (OLD.state='dispatching' AND NEW.state IN ('accepted','failed','uncertain','cancelled'))
  ) THEN RAISE EXCEPTION 'Mail witness state transition refused'; END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS one_referral_mail_witness_immutable ON one_referral_mail_witness_operations;
CREATE TRIGGER one_referral_mail_witness_immutable BEFORE UPDATE OR DELETE ON one_referral_mail_witness_operations
  FOR EACH ROW EXECUTE FUNCTION one_referral_mail_witness_immutable();
