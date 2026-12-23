-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
BEGIN;
LOCK TABLE feed_attention_settings,feed_attention_digest_deliveries,feed_attention_decision_metrics,system_push_outbox IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
  IF EXISTS(SELECT 1 FROM feed_attention_digest_deliveries)
    OR EXISTS(SELECT 1 FROM feed_attention_decision_metrics)
    OR EXISTS(SELECT 1 FROM feed_attention_settings WHERE digest_enabled OR time_zone IS NOT NULL)
    OR EXISTS(SELECT 1 FROM system_push_outbox WHERE source_kind='feed_digest') THEN
    RAISE EXCEPTION 'feed_digest_has_state_disable_attention_and_retain_schema';
  END IF;
END $$;
DROP TABLE IF EXISTS feed_attention_digest_deliveries;
DROP TABLE IF EXISTS feed_attention_decision_metrics;
DROP FUNCTION IF EXISTS feed_attention_digest_versions_valid(JSONB);
ALTER TABLE feed_attention_settings DROP CONSTRAINT IF EXISTS feed_attention_digest_zone_required;
ALTER TABLE feed_attention_settings DROP COLUMN IF EXISTS time_zone,
  DROP COLUMN IF EXISTS digest_enabled, DROP COLUMN IF EXISTS schedule_revision;
ALTER TABLE system_push_outbox DROP CONSTRAINT IF EXISTS system_push_outbox_source_kind_check,
  ADD CONSTRAINT system_push_outbox_source_kind_check CHECK(source_kind IN (
    'share','location_request','circle_member','connection_request',
    'calendar_email_followup','answer_request','scheduled_run'
  ));
COMMIT;
