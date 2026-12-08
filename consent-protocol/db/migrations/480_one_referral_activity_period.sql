-- Install inert. Activate a fresh period only after the candidate runtime is
-- verified in the target environment. Never erase historical awards or claims.
CREATE TABLE IF NOT EXISTS one_referral_completions (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('gmail_send','calendar_change','pkm_commit')),
  source_key TEXT NOT NULL CHECK (length(source_key) BETWEEN 1 AND 256),
  completed_at TIMESTAMPTZ NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (user_id,source_kind,source_key)
);
CREATE INDEX IF NOT EXISTS one_referral_completions_owner_time
  ON one_referral_completions(user_id,completed_at,id);

CREATE TABLE IF NOT EXISTS one_referral_scoring_periods (
  period_id TEXT PRIMARY KEY CHECK (length(period_id) BETWEEN 1 AND 80),
  starts_at TIMESTAMPTZ NOT NULL,
  completion_floor BIGINT NOT NULL CHECK (completion_floor>=0),
  score_floor BIGINT NOT NULL CHECK (score_floor>=0),
  points_per_completion INTEGER NOT NULL DEFAULT 10 CHECK (points_per_completion=10),
  required_active_seconds INTEGER NOT NULL DEFAULT 900 CHECK (required_active_seconds=900),
  deployment_sha TEXT NOT NULL CHECK (deployment_sha ~ '^[a-f0-9]{40}$'),
  environment TEXT NOT NULL CHECK (environment IN ('uat','production')),
  coverage_scope TEXT NOT NULL DEFAULT 'all_features'
    CHECK (coverage_scope IN ('all_features','verified_sources')),
  CHECK (coverage_scope<>'verified_sources' OR environment='uat')
);
CREATE TABLE IF NOT EXISTS one_referral_activity_receipts (
  completion_id BIGINT PRIMARY KEY REFERENCES one_referral_completions(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
  period_id TEXT NOT NULL REFERENCES one_referral_scoring_periods(period_id),
  score_event_id BIGINT NOT NULL UNIQUE REFERENCES one_referral_score_events(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS one_referral_activity_receipts_period
  ON one_referral_activity_receipts(period_id,score_event_id);
CREATE INDEX IF NOT EXISTS one_referral_activity_receipts_owner
  ON one_referral_activity_receipts(user_id);
ALTER TABLE one_referral_leaderboard_snapshots ADD COLUMN IF NOT EXISTS period_id TEXT
  REFERENCES one_referral_scoring_periods(period_id);
ALTER TABLE one_referral_relationships ADD COLUMN IF NOT EXISTS scoring_period_id TEXT
  REFERENCES one_referral_scoring_periods(period_id);

CREATE OR REPLACE VIEW one_referral_active_period AS
  SELECT * FROM one_referral_scoring_periods ORDER BY starts_at DESC LIMIT 1;
CREATE OR REPLACE VIEW one_referral_visible_scores AS
  SELECT e.* FROM one_referral_score_events e
  WHERE NOT EXISTS (SELECT 1 FROM one_referral_active_period)
     OR EXISTS (SELECT 1 FROM one_referral_activity_receipts r
       JOIN one_referral_active_period p ON p.period_id=r.period_id
       WHERE r.score_event_id=COALESCE(e.reverses_event_id,e.id));
CREATE OR REPLACE VIEW one_referral_visible_relationships AS
  SELECT r.* FROM one_referral_relationships r
  WHERE NOT EXISTS (SELECT 1 FROM one_referral_active_period)
     OR EXISTS (SELECT 1 FROM one_referral_attributions a,one_referral_active_period p
       WHERE a.id=r.attribution_id AND a.first_seen_at>=p.starts_at
         AND r.scoring_period_id=p.period_id);

CREATE OR REPLACE FUNCTION one_referral_period_immutable() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'scoring periods are immutable; use a new period';
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS one_referral_period_immutable ON one_referral_scoring_periods;
CREATE TRIGGER one_referral_period_immutable BEFORE UPDATE OR DELETE ON one_referral_scoring_periods
  FOR EACH ROW EXECUTE FUNCTION one_referral_period_immutable();

CREATE OR REPLACE FUNCTION one_referral_receipt_guard() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP='DELETE' AND (NOT EXISTS(SELECT 1 FROM actor_profiles WHERE user_id=OLD.user_id)
    OR EXISTS(SELECT 1 FROM account_deletion_tombstones WHERE
      user_id_hash='sha256:'||encode(sha256(convert_to(OLD.user_id,'UTF8')),'hex'))) THEN
    RETURN OLD;
  END IF;
  IF TG_OP<>'INSERT' THEN
    RAISE EXCEPTION 'completion history is immutable except for account deletion';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM one_referral_completions c
    JOIN one_referral_score_events s ON s.id=NEW.score_event_id
    JOIN one_referral_scoring_periods p ON p.period_id=NEW.period_id
    WHERE c.id=NEW.completion_id AND c.user_id=NEW.user_id AND s.user_id=NEW.user_id
      AND c.id>p.completion_floor AND s.id>p.score_floor AND c.completed_at>=p.starts_at
      AND c.completed_at<=c.recorded_at AND s.created_at=c.completed_at
      AND s.points=p.points_per_completion AND s.reverses_event_id IS NULL
      AND s.idempotency_key='verified_completion:'||c.id) THEN
    RAISE EXCEPTION 'completion receipt binding invalid';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS one_referral_completion_immutable ON one_referral_completions;
CREATE TRIGGER one_referral_completion_immutable BEFORE UPDATE OR DELETE ON one_referral_completions
  FOR EACH ROW EXECUTE FUNCTION one_referral_receipt_guard();
DROP TRIGGER IF EXISTS one_referral_receipt_guard ON one_referral_activity_receipts;
CREATE TRIGGER one_referral_receipt_guard BEFORE INSERT OR UPDATE OR DELETE ON one_referral_activity_receipts
  FOR EACH ROW EXECUTE FUNCTION one_referral_receipt_guard();

-- The append-only award and its receipt commit with the confirmed product effect.
-- A legacy worker or telemetry writer cannot create membership in this view.
CREATE OR REPLACE FUNCTION one_referral_award_completion() RETURNS TRIGGER AS $$
DECLARE p one_referral_scoring_periods%ROWTYPE; cfg INTEGER; award_id BIGINT;
BEGIN
  SELECT * INTO p FROM one_referral_active_period;
  IF NOT FOUND OR NEW.id<=p.completion_floor OR NEW.completed_at<p.starts_at
     OR NEW.completed_at>NEW.recorded_at THEN RETURN NEW; END IF;
  SELECT version INTO STRICT cfg FROM one_referral_program_settings
    WHERE activated_at IS NOT NULL AND retired_at IS NULL;
  INSERT INTO one_referral_score_events(user_id,event_type,points,coins,settings_version,idempotency_key,created_at)
    VALUES(NEW.user_id,'agent_usage',p.points_per_completion,0,cfg,
      'verified_completion:'||NEW.id,NEW.completed_at)
    RETURNING id INTO award_id;
  INSERT INTO one_referral_activity_receipts(completion_id,user_id,period_id,score_event_id)
    VALUES(NEW.id,NEW.user_id,p.period_id,award_id);
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS one_referral_award_completion ON one_referral_completions;
CREATE TRIGGER one_referral_award_completion AFTER INSERT ON one_referral_completions
  FOR EACH ROW EXECUTE FUNCTION one_referral_award_completion();

-- Provider-confirmed mail, including drafts/calendar/KYC sharing the same action.
CREATE OR REPLACE FUNCTION one_referral_mail_completion() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.state='sent' AND OLD.state='sending' AND NEW.sent_at IS NOT NULL
     AND NULLIF(btrim(NEW.gmail_message_id),'') IS NOT NULL
     AND EXISTS(SELECT 1 FROM actor_profiles WHERE user_id=NEW.user_id)
     AND NOT EXISTS(SELECT 1 FROM account_deletion_tombstones WHERE
       user_id_hash='sha256:'||encode(sha256(convert_to(NEW.user_id,'UTF8')),'hex')) THEN
    INSERT INTO one_referral_completions(user_id,source_kind,source_key,completed_at)
      VALUES(NEW.user_id,'gmail_send',NEW.action_id,NEW.sent_at) ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS one_referral_mail_completion ON gmail_owner_send_actions;
CREATE TRIGGER one_referral_mail_completion AFTER UPDATE ON gmail_owner_send_actions
  FOR EACH ROW EXECUTE FUNCTION one_referral_mail_completion();

-- Keep the content-free receipt when the executed proposal is purged.
CREATE OR REPLACE FUNCTION one_referral_calendar_completion() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.status='executed' AND OLD.status='executing' AND NEW.executed_at IS NOT NULL
     AND EXISTS(SELECT 1 FROM actor_profiles WHERE user_id=NEW.user_id)
     AND NOT EXISTS(SELECT 1 FROM account_deletion_tombstones WHERE
       user_id_hash='sha256:'||encode(sha256(convert_to(NEW.user_id,'UTF8')),'hex')) THEN
    INSERT INTO one_referral_completions(user_id,source_kind,source_key,completed_at)
      VALUES(NEW.user_id,'calendar_change',NEW.proposal_id,NEW.executed_at) ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS one_referral_calendar_completion ON google_calendar_action_proposals;
CREATE TRIGGER one_referral_calendar_completion AFTER UPDATE ON google_calendar_action_proposals
  FOR EACH ROW EXECUTE FUNCTION one_referral_calendar_completion();

-- A confirmed logical mutation, not every encrypted blob rewrite. Domains using
-- the same PKM commit (Memory/Finance/Tasks/etc.) share one deduplication key.
CREATE OR REPLACE FUNCTION one_referral_pkm_completion() RETURNS TRIGGER AS $$
DECLARE committed pkm_domain_commits%ROWTYPE; binding BYTEA; expected_id UUID;
BEGIN
  IF NEW.operation_type='content_write'
     AND NEW.metadata#>>'{provenance,authorization_mode}'='owner_confirmed'
     AND NULLIF(NEW.metadata#>>'{provenance,confirmation_receipt_id}','') IS NOT NULL
     AND NULLIF(NEW.metadata#>>'{provenance,mutation_plan_id}','') IS NOT NULL
     AND EXISTS(SELECT 1 FROM actor_profiles WHERE user_id=NEW.user_id)
     AND NOT EXISTS(SELECT 1 FROM account_deletion_tombstones WHERE
       user_id_hash='sha256:'||encode(sha256(convert_to(NEW.user_id,'UTF8')),'hex')) THEN
    -- UUIDv5, identical to derive_pkm_mutation_commit_id. Validate the exact
    -- logical commit even when recovery reuses a content revision.
    binding := digest(uuid_send('6abc6948-27ac-5994-8b00-6fef0a72a556'::UUID)||
      convert_to(NEW.user_id||':'||NEW.domain||':'||
        (NEW.metadata#>>'{provenance,mutation_plan_id}'),'UTF8'),'sha1');
    binding := set_byte(set_byte(binding,6,(get_byte(binding,6)&15)|80),8,(get_byte(binding,8)&63)|128);
    expected_id := encode(substring(binding FROM 1 FOR 16),'hex')::UUID;
    SELECT * INTO committed FROM pkm_domain_commits c
      WHERE c.commit_id=expected_id AND c.user_id=NEW.user_id
        AND c.domain=NEW.domain AND c.commit_kind='mutation'
        AND c.result_content_revision::TEXT=NEW.metadata->>'data_version';
    IF NOT FOUND THEN RETURN NEW; END IF;
    INSERT INTO one_referral_completions(user_id,source_kind,source_key,completed_at)
      VALUES(NEW.user_id,'pkm_commit',committed.commit_id::TEXT,committed.created_at)
      ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS one_referral_pkm_completion ON pkm_events;
CREATE CONSTRAINT TRIGGER one_referral_pkm_completion AFTER INSERT ON pkm_events
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION one_referral_pkm_completion();

REVOKE ALL ON one_referral_completions,one_referral_scoring_periods,
  one_referral_activity_receipts,one_referral_active_period,
  one_referral_visible_scores,one_referral_visible_relationships FROM PUBLIC;
ALTER TABLE one_referral_completions ENABLE ROW LEVEL SECURITY;
ALTER TABLE one_referral_scoring_periods ENABLE ROW LEVEL SECURITY;
ALTER TABLE one_referral_activity_receipts ENABLE ROW LEVEL SECURITY;
DO $$ DECLARE role_name TEXT; BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated'] LOOP
    IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=role_name) THEN
      EXECUTE format('REVOKE ALL ON one_referral_completions,one_referral_scoring_periods,one_referral_activity_receipts,one_referral_active_period,one_referral_visible_scores,one_referral_visible_relationships FROM %I',role_name);
    END IF;
  END LOOP;
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
    GRANT SELECT,INSERT,DELETE ON one_referral_completions,one_referral_activity_receipts TO service_role;
    GRANT SELECT ON one_referral_scoring_periods,one_referral_active_period,
      one_referral_visible_scores,one_referral_visible_relationships TO service_role;
    GRANT USAGE,SELECT ON SEQUENCE one_referral_completions_id_seq TO service_role;
  END IF;
  IF to_regprocedure('install_account_deletion_write_guards()') IS NOT NULL THEN
    PERFORM install_account_deletion_write_guards();
  END IF;
END $$;
