-- Extend 480 at the existing domain settlement owners. No historical scan,
-- client success report or best-effort observation can create a completion.
ALTER TABLE one_referral_completions
  DROP CONSTRAINT IF EXISTS one_referral_completions_source_kind_check;
ALTER TABLE one_referral_completions
  ADD CONSTRAINT one_referral_completions_source_kind_check CHECK (source_kind IN (
    'gmail_send','calendar_change','pkm_commit','location_operation','crm_intent','drive_permission'));

CREATE OR REPLACE FUNCTION one_referral_location_completion() RETURNS TRIGGER AS $$
BEGIN
  IF OLD.user_id IS DISTINCT FROM NEW.user_id
     OR OLD.operation_id IS DISTINCT FROM NEW.operation_id THEN RETURN NEW; END IF;
  INSERT INTO one_referral_completions(user_id,source_kind,source_key,completed_at)
    SELECT d.user_id,'location_operation',d.operation_id,d.settled_at
    FROM one_action_directive_ledger d
    WHERE d.directive_id=NEW.directive_id AND d.user_id=NEW.user_id
      AND d.operation_id=NEW.operation_id AND d.channel='command' AND d.command_effect='action'
      AND d.state='settled' AND d.settlement_status='succeeded'
      AND d.settled_at IS NOT NULL AND d.settled_at<=clock_timestamp()
      AND length(d.operation_id) BETWEEN 1 AND 256
      AND ((d.effect_request_hmac IS NOT NULL AND d.effect_receipt IS NOT NULL
        AND d.action_id IN ('location.rename_circle','location.remove_from_circle','location.leave_circle',
          'location.delete_circle','location.accept_circle_invite','location.decline_circle_invite',
          'location.create_public_link','location.revoke_public_link','location.confirm_nearby_check_in',
          'location.checkout_nearby','location.add_emergency_contact','location.remove_emergency_contact'))
        OR (d.settlement_reason_code IN ('verified_audience_receipts','verified_membership_receipts')
          AND d.action_id LIKE 'location.%'))
      AND (d.action_id<>'location.checkout_nearby' OR d.effect_receipt->>'checkout_transitioned'='true')
      AND (d.action_id NOT IN ('location.add_emergency_contact','location.remove_emergency_contact')
        OR d.effect_receipt->>'changed'='true')
      AND (d.settlement_reason_code IS DISTINCT FROM 'verified_membership_receipts'
        OR EXISTS (SELECT 1 FROM jsonb_each(COALESCE(d.membership_receipts,'{}'::jsonb)) r
          WHERE CASE WHEN jsonb_typeof(r.value->'result'->'addedUserIds')='array'
            THEN jsonb_array_length(r.value->'result'->'addedUserIds') ELSE 0 END>0))
      AND EXISTS (SELECT 1 FROM actor_profiles WHERE user_id=d.user_id)
      AND NOT EXISTS (SELECT 1 FROM account_deletion_tombstones WHERE
        user_id_hash='sha256:'||encode(sha256(convert_to(d.user_id,'UTF8')),'hex'))
    ON CONFLICT (user_id,source_kind,source_key) DO NOTHING;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS one_referral_location_completion ON one_action_directive_ledger;
CREATE CONSTRAINT TRIGGER one_referral_location_completion AFTER UPDATE ON one_action_directive_ledger
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.state='settled' AND NEW.settlement_status='succeeded'
    AND (OLD.state IS DISTINCT FROM 'settled' OR OLD.settlement_status IS DISTINCT FROM 'succeeded'))
  EXECUTE FUNCTION one_referral_location_completion();

-- The intent and audit writers can commit separately. Observe both existing
-- owners, and admit only their complete owner/intent/approval/readback chain.
CREATE OR REPLACE FUNCTION one_referral_crm_completion() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF OLD.user_id IS DISTINCT FROM NEW.user_id OR OLD.intent_id IS DISTINCT FROM NEW.intent_id THEN
      RETURN NEW;
    END IF;
  END IF;
  -- Intent settlement and audit publication can cross a scoring boundary.
  -- Preserve the earlier source timestamp so delayed evidence cannot turn an
  -- already completed operation into new-period activity.
  INSERT INTO one_referral_completions(user_id,source_kind,source_key,completed_at)
    SELECT i.user_id,'crm_intent',i.intent_id,LEAST(i.updated_at,MIN(a.created_at))
    FROM connected_system_intents i JOIN connected_system_audit_events a
      ON a.intent_id=i.intent_id AND a.user_id=i.user_id AND a.approval_id=i.approval_id
    WHERE i.intent_id=NEW.intent_id AND i.user_id=NEW.user_id
      AND i.status='succeeded' AND i.result_class='succeeded'
      AND i.updated_at IS NOT NULL AND i.updated_at<=clock_timestamp()
      AND NULLIF(btrim(i.approval_id),'') IS NOT NULL AND length(i.intent_id) BETWEEN 1 AND 256
      AND a.status='succeeded' AND a.mcp_result_class='succeeded' AND a.readback_result_class='succeeded'
      AND a.action IN ('create','update','delete') AND a.action=i.action
      AND EXISTS (SELECT 1 FROM actor_profiles WHERE user_id=i.user_id)
      AND NOT EXISTS (SELECT 1 FROM account_deletion_tombstones WHERE
        user_id_hash='sha256:'||encode(sha256(convert_to(i.user_id,'UTF8')),'hex'))
    GROUP BY i.user_id,i.intent_id,i.updated_at
    HAVING MIN(a.created_at) IS NOT NULL AND MIN(a.created_at)<=clock_timestamp()
    ON CONFLICT (user_id,source_kind,source_key) DO NOTHING;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS one_referral_crm_intent_completion ON connected_system_intents;
CREATE CONSTRAINT TRIGGER one_referral_crm_intent_completion AFTER UPDATE ON connected_system_intents
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.status='succeeded' AND NEW.result_class='succeeded'
    AND (OLD.status IS DISTINCT FROM 'succeeded' OR OLD.result_class IS DISTINCT FROM 'succeeded'))
  EXECUTE FUNCTION one_referral_crm_completion();
DROP TRIGGER IF EXISTS one_referral_crm_audit_completion ON connected_system_audit_events;
CREATE CONSTRAINT TRIGGER one_referral_crm_audit_completion AFTER INSERT ON connected_system_audit_events
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.status='succeeded' AND NEW.mcp_result_class='succeeded' AND NEW.readback_result_class='succeeded'
    AND NEW.action IN ('create','update','delete'))
  EXECUTE FUNCTION one_referral_crm_completion();

CREATE OR REPLACE FUNCTION one_referral_drive_completion() RETURNS TRIGGER AS $$
BEGIN
  IF OLD.user_id IS DISTINCT FROM NEW.user_id
     OR OLD.operation_id IS DISTINCT FROM NEW.operation_id THEN RETURN NEW; END IF;
  INSERT INTO one_referral_completions(user_id,source_kind,source_key,completed_at)
    SELECT o.user_id,'drive_permission',o.operation_id::text,o.settled_at
    FROM drive_share_permission_operations o
    JOIN one_action_directive_ledger d ON d.user_id=o.user_id AND d.operation_id=o.batch_id
      AND d.document_request_id=o.request_id AND d.document_request_revision=o.review_revision
    JOIN drive_share_reviews v ON v.directive_id=d.directive_id AND v.request_id=o.request_id
      AND v.revision=o.review_revision AND v.user_id=o.user_id
    WHERE o.operation_id=NEW.operation_id AND o.user_id=NEW.user_id
      AND o.kind='grant' AND o.state='succeeded' AND o.receipt_envelope IS NOT NULL
      AND d.channel='document_review' AND d.action_id='documents.share_originals'
      AND d.state='consumed' AND d.confirmed_at IS NOT NULL AND d.consumed_at IS NOT NULL
      AND v.decision='approved' AND o.settled_at IS NOT NULL AND o.settled_at<=clock_timestamp()
      AND EXISTS (SELECT 1 FROM actor_profiles WHERE user_id=o.user_id)
      AND NOT EXISTS (SELECT 1 FROM account_deletion_tombstones WHERE
        user_id_hash='sha256:'||encode(sha256(convert_to(o.user_id,'UTF8')),'hex'))
    ON CONFLICT (user_id,source_kind,source_key) DO NOTHING;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS one_referral_drive_completion ON drive_share_permission_operations;
CREATE CONSTRAINT TRIGGER one_referral_drive_completion AFTER UPDATE ON drive_share_permission_operations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.state='succeeded' AND OLD.state IS DISTINCT FROM 'succeeded')
  EXECUTE FUNCTION one_referral_drive_completion();

REVOKE ALL ON FUNCTION one_referral_location_completion(),one_referral_crm_completion(),
  one_referral_drive_completion() FROM PUBLIC;
