-- Retain earned qualification evidence through application rollback.
BEGIN;
DO $$ BEGIN
  IF EXISTS(SELECT 1 FROM one_referral_presence_progress)
     OR EXISTS(SELECT 1 FROM one_agent_engagement_sessions WHERE presence_period_id IS NOT NULL) THEN
    RAISE EXCEPTION '481 rollback refused: preserve recorded presence and replay state';
  END IF;
END $$;
DROP TABLE IF EXISTS one_referral_presence_progress;
DROP FUNCTION IF EXISTS one_referral_presence_guard();
DROP FUNCTION IF EXISTS one_referral_presence_ready_at(TSTZMULTIRANGE);
DROP FUNCTION IF EXISTS one_referral_presence_seconds(TSTZMULTIRANGE);
DROP INDEX IF EXISTS one_agent_engagement_presence_client;
ALTER TABLE one_agent_engagement_sessions
  DROP COLUMN IF EXISTS presence_period_id,
  DROP COLUMN IF EXISTS presence_relationship_id,
  DROP COLUMN IF EXISTS presence_sequence,
  DROP COLUMN IF EXISTS presence_last_interaction_at,
  DROP COLUMN IF EXISTS presence_foreground;
COMMIT;
