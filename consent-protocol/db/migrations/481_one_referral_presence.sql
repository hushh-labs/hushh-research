-- Server-bounded referral presence. Presence never writes a score or completion.
CREATE OR REPLACE FUNCTION one_referral_presence_seconds(covered TSTZMULTIRANGE)
RETURNS INTEGER LANGUAGE SQL IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT COALESCE(FLOOR(SUM(EXTRACT(EPOCH FROM upper(part)-lower(part))))::INTEGER,0)
    FROM unnest(covered) part
$$;

CREATE OR REPLACE FUNCTION one_referral_presence_ready_at(covered TSTZMULTIRANGE)
RETURNS TIMESTAMPTZ LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $$
DECLARE part TSTZRANGE; remaining INTEGER := 900; seconds INTEGER;
BEGIN
  FOR part IN SELECT value FROM unnest(covered) value ORDER BY lower(value) LOOP
    seconds := EXTRACT(EPOCH FROM upper(part)-lower(part))::INTEGER;
    IF seconds>=remaining THEN
      RETURN lower(part)+make_interval(secs=>remaining);
    END IF;
    remaining := remaining-seconds;
  END LOOP;
  RETURN NULL;
END $$;

CREATE TABLE IF NOT EXISTS one_referral_presence_progress (
  user_id TEXT NOT NULL REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
  period_id TEXT NOT NULL REFERENCES one_referral_scoring_periods(period_id),
  relationship_id UUID NOT NULL REFERENCES one_referral_relationships(id) ON DELETE CASCADE,
  covered_intervals TSTZMULTIRANGE NOT NULL DEFAULT '{}'::TSTZMULTIRANGE,
  credited_active_seconds INTEGER GENERATED ALWAYS AS
    (LEAST(900,one_referral_presence_seconds(covered_intervals))) STORED,
  ready_at TIMESTAMPTZ GENERATED ALWAYS AS
    (one_referral_presence_ready_at(covered_intervals)) STORED,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(user_id,period_id),
  UNIQUE(relationship_id,period_id),
  CHECK(one_referral_presence_seconds(covered_intervals) BETWEEN 0 AND 929)
);

ALTER TABLE one_agent_engagement_sessions
  ADD COLUMN IF NOT EXISTS presence_period_id TEXT REFERENCES one_referral_scoring_periods(period_id),
  ADD COLUMN IF NOT EXISTS presence_relationship_id UUID REFERENCES one_referral_relationships(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS presence_sequence BIGINT NOT NULL DEFAULT -1 CHECK(presence_sequence>=-1),
  ADD COLUMN IF NOT EXISTS presence_last_interaction_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS presence_foreground BOOLEAN NOT NULL DEFAULT FALSE;
CREATE UNIQUE INDEX IF NOT EXISTS one_agent_engagement_presence_client
  ON one_agent_engagement_sessions(user_id,presence_period_id,client_session_id)
  WHERE presence_period_id IS NOT NULL;

CREATE OR REPLACE FUNCTION one_referral_presence_guard() RETURNS TRIGGER AS $$
DECLARE eligible_from TIMESTAMPTZ; deadline TIMESTAMPTZ;
BEGIN
  IF TG_OP='DELETE' THEN
    IF NOT EXISTS(SELECT 1 FROM actor_profiles WHERE user_id=OLD.user_id)
       OR NOT EXISTS(SELECT 1 FROM one_referral_relationships WHERE id=OLD.relationship_id)
       OR EXISTS(SELECT 1 FROM account_deletion_tombstones WHERE
         user_id_hash='sha256:'||encode(sha256(convert_to(OLD.user_id,'UTF8')),'hex')) THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'presence progress is retained until relationship or account deletion';
  END IF;
  IF TG_OP='UPDATE' AND (NEW.user_id IS DISTINCT FROM OLD.user_id
    OR NEW.period_id IS DISTINCT FROM OLD.period_id
    OR NEW.relationship_id IS DISTINCT FROM OLD.relationship_id
    OR NOT NEW.covered_intervals @> OLD.covered_intervals
    OR NEW.updated_at<OLD.updated_at) THEN
    RAISE EXCEPTION 'presence owner, period and credited intervals cannot be replaced';
  END IF;
  SELECT GREATEST(p.starts_at,r.created_at,to_timestamp(v.setup_completed_at/1000.0)),
    r.created_at+rules.qualification_window_days*INTERVAL '1 day'
    INTO eligible_from,deadline
    FROM one_referral_relationships r
    JOIN one_referral_attributions a ON a.id=r.attribution_id
    JOIN one_referral_scoring_periods p ON p.period_id=NEW.period_id
    JOIN one_referral_policies rules ON rules.version=r.policy_version
    JOIN vault_keys v ON v.user_id=r.referred_user_id
    JOIN actor_identity_cache identity ON identity.user_id=r.referred_user_id
    WHERE r.id=NEW.relationship_id AND r.referred_user_id=NEW.user_id
      AND r.scoring_period_id=p.period_id
      AND a.first_seen_at>=p.starts_at AND v.setup_completed
      AND v.setup_completed_at IS NOT NULL AND identity.phone_verified;
  IF NOT FOUND OR EXISTS(SELECT 1 FROM unnest(NEW.covered_intervals) part
    WHERE lower_inf(part) OR upper_inf(part) OR lower(part)<eligible_from
      OR upper(part)>=deadline OR upper(part)>NEW.updated_at
      OR date_trunc('second',lower(part))<>lower(part)
      OR date_trunc('second',upper(part))<>upper(part)) THEN
    RAISE EXCEPTION 'presence intervals require eligible, finite server-time bounds';
  END IF;
  IF TG_OP='UPDATE' AND OLD.ready_at IS NOT NULL
    AND NEW.covered_intervals IS DISTINCT FROM OLD.covered_intervals THEN
    RAISE EXCEPTION 'completed presence progress is settled';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS one_referral_presence_guard ON one_referral_presence_progress;
CREATE TRIGGER one_referral_presence_guard BEFORE INSERT OR UPDATE OR DELETE ON one_referral_presence_progress
  FOR EACH ROW EXECUTE FUNCTION one_referral_presence_guard();

ALTER TABLE one_referral_presence_progress ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON one_referral_presence_progress FROM PUBLIC;
DO $$ DECLARE role_name TEXT; BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated'] LOOP
    IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=role_name) THEN
      EXECUTE format('REVOKE ALL ON one_referral_presence_progress FROM %I',role_name);
    END IF;
  END LOOP;
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
    GRANT SELECT,INSERT,UPDATE,DELETE ON one_referral_presence_progress TO service_role;
  END IF;
  IF to_regprocedure('install_account_deletion_write_guards()') IS NOT NULL THEN
    PERFORM install_account_deletion_write_guards();
  END IF;
END $$;
