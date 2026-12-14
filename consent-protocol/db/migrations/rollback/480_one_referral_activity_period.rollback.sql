-- Roll back only an unactivated installation. Never erase an active period,
-- completion receipt or earned award to make an application rollback easier.
BEGIN;
DO $$ BEGIN
  IF EXISTS(SELECT 1 FROM one_referral_scoring_periods)
     OR EXISTS(SELECT 1 FROM one_referral_completions) THEN
    RAISE EXCEPTION '480 rollback refused: preserve period/completion history';
  END IF;
END $$;
DROP TRIGGER IF EXISTS one_referral_mail_completion ON gmail_owner_send_actions;
DROP TRIGGER IF EXISTS one_referral_calendar_completion ON google_calendar_action_proposals;
DROP TRIGGER IF EXISTS one_referral_pkm_completion ON pkm_events;
DROP FUNCTION IF EXISTS one_referral_mail_completion();
DROP FUNCTION IF EXISTS one_referral_calendar_completion();
DROP FUNCTION IF EXISTS one_referral_pkm_completion();
DROP VIEW IF EXISTS one_referral_visible_relationships,one_referral_visible_scores,one_referral_active_period;
ALTER TABLE one_referral_leaderboard_snapshots DROP COLUMN IF EXISTS period_id;
ALTER TABLE one_referral_relationships DROP COLUMN IF EXISTS scoring_period_id;
DROP TABLE IF EXISTS one_referral_activity_receipts,one_referral_completions,one_referral_scoring_periods;
DROP FUNCTION IF EXISTS one_referral_award_completion();
DROP FUNCTION IF EXISTS one_referral_period_immutable();
DROP FUNCTION IF EXISTS one_referral_receipt_guard();
COMMIT;
