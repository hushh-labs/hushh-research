-- Preserve durable domain completions and their earned awards on rollback.
BEGIN;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM one_referral_completions
    WHERE source_kind IN ('location_operation','crm_intent','drive_permission')) THEN
    RAISE EXCEPTION '482 rollback refused: preserve domain completion history';
  END IF;
END $$;
DROP TRIGGER IF EXISTS one_referral_location_completion ON one_action_directive_ledger;
DROP TRIGGER IF EXISTS one_referral_crm_intent_completion ON connected_system_intents;
DROP TRIGGER IF EXISTS one_referral_crm_audit_completion ON connected_system_audit_events;
DROP TRIGGER IF EXISTS one_referral_drive_completion ON drive_share_permission_operations;
DROP FUNCTION IF EXISTS one_referral_location_completion();
DROP FUNCTION IF EXISTS one_referral_crm_completion();
DROP FUNCTION IF EXISTS one_referral_drive_completion();
ALTER TABLE one_referral_completions DROP CONSTRAINT one_referral_completions_source_kind_check;
ALTER TABLE one_referral_completions ADD CONSTRAINT one_referral_completions_source_kind_check
  CHECK (source_kind IN ('gmail_send','calendar_change','pkm_commit'));
COMMIT;
