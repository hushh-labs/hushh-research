-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- Owner opt-in and structural delivery receipts; no case text or private content.
CREATE OR REPLACE FUNCTION feed_attention_digest_versions_valid(value JSONB) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT CASE WHEN jsonb_typeof(value) <> 'array' THEN FALSE ELSE
    jsonb_array_length(value) BETWEEN 1 AND 20 AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(value) entry WHERE
      CASE WHEN jsonb_typeof(entry) <> 'object' THEN TRUE ELSE
        jsonb_typeof(entry->'case_id') IS DISTINCT FROM 'string'
        OR jsonb_typeof(entry->'version') IS DISTINCT FROM 'string'
        OR entry->>'case_id' !~ '^[a-f0-9]{64}$'
        OR entry->>'version' !~ '^[a-f0-9]{64}$'
        OR entry - 'case_id' - 'version' <> '{}'::jsonb END
    ) END;
$$;
ALTER TABLE feed_attention_settings
  ADD COLUMN IF NOT EXISTS time_zone TEXT CHECK(time_zone IS NULL OR length(time_zone) BETWEEN 1 AND 64),
  ADD COLUMN IF NOT EXISTS digest_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS schedule_revision BIGINT NOT NULL DEFAULT 1 CHECK(schedule_revision > 0);
ALTER TABLE feed_attention_settings DROP CONSTRAINT IF EXISTS feed_attention_digest_zone_required,
  ADD CONSTRAINT feed_attention_digest_zone_required CHECK(NOT digest_enabled OR time_zone IS NOT NULL);

CREATE TABLE IF NOT EXISTS feed_attention_digest_deliveries (
  id UUID PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
  local_date DATE NOT NULL,
  slot_time TEXT NOT NULL CHECK(slot_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  time_zone TEXT NOT NULL CHECK(length(time_zone) BETWEEN 1 AND 64),
  scheduled_for TIMESTAMPTZ NOT NULL,
  schedule_revision BIGINT NOT NULL CHECK(schedule_revision > 0),
  case_versions JSONB NOT NULL CHECK(feed_attention_digest_versions_valid(case_versions)),
  accepted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(user_id,local_date,slot_time)
);
CREATE INDEX IF NOT EXISTS feed_attention_digest_owner_time ON feed_attention_digest_deliveries(user_id,created_at DESC);
CREATE INDEX IF NOT EXISTS feed_attention_digest_case_versions ON feed_attention_digest_deliveries USING gin(case_versions jsonb_path_ops);
CREATE TABLE IF NOT EXISTS feed_attention_decision_metrics (
  user_id TEXT NOT NULL REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
  source_key TEXT NOT NULL CHECK(source_key ~ '^[a-f0-9]{64}$'),
  reviewed_case_id TEXT NOT NULL CHECK(reviewed_case_id ~ '^[a-f0-9]{64}$'),
  reviewed_version TEXT NOT NULL CHECK(reviewed_version ~ '^[a-f0-9]{64}$'),
  reviewed_at TIMESTAMPTZ NOT NULL,
  was_blocker BOOLEAN NOT NULL DEFAULT FALSE,
  observed_resolved_at TIMESTAMPTZ,
  outcome TEXT CHECK(outcome IN ('approved','declined','cancelled','revoked','expired','completed')),
  PRIMARY KEY(user_id,source_key),
  CHECK((observed_resolved_at IS NULL AND outcome IS NULL) OR (observed_resolved_at IS NOT NULL AND observed_resolved_at>=reviewed_at AND outcome IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS feed_attention_resolution_time ON feed_attention_decision_metrics(observed_resolved_at);
ALTER TABLE feed_attention_digest_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE feed_attention_decision_metrics ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON feed_attention_digest_deliveries,feed_attention_decision_metrics FROM PUBLIC;
DO $$ DECLARE role_name TEXT; BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated'] LOOP
    IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=role_name) THEN
      EXECUTE format('REVOKE ALL ON feed_attention_digest_deliveries,feed_attention_decision_metrics FROM %I',role_name);
    END IF;
  END LOOP;
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
    GRANT SELECT,INSERT,UPDATE,DELETE ON feed_attention_digest_deliveries,feed_attention_decision_metrics TO service_role;
  END IF;
END $$;
ALTER TABLE system_push_outbox
  DROP CONSTRAINT IF EXISTS system_push_outbox_source_kind_check,
  ADD CONSTRAINT system_push_outbox_source_kind_check CHECK(source_kind IN (
    'share','location_request','circle_member','connection_request',
    'calendar_email_followup','answer_request','scheduled_run','feed_digest'
  ));
COMMENT ON TABLE feed_attention_digest_deliveries IS 'Owner Feed digest slot and opaque case-version delivery receipts. Provider acceptance is not device receipt or read.';
SELECT install_account_deletion_write_guards();
