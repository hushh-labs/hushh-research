-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- Bind each opt-in to the mailbox's read grant. A token refresh leaves this UUID unchanged.

LOCK TABLE kai_gmail_connections IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE gmail_personal_information_request_preferences
  ADD COLUMN IF NOT EXISTS monitor_mail_generation UUID,
  ADD COLUMN IF NOT EXISTS monitor_subject_sha256 TEXT;
ALTER TABLE gmail_personal_information_requests
  ADD COLUMN IF NOT EXISTS monitor_retired BOOLEAN NOT NULL DEFAULT FALSE;

-- Preserve a legacy opt-in only when it postdates the last possible account
-- replacement. connected_at alone survives reconnection and cannot prove this.
UPDATE gmail_personal_information_request_preferences p
SET monitor_mail_generation = c.followup_read_generation,
    monitor_subject_sha256 = encode(sha256(convert_to(c.google_sub, 'UTF8')), 'hex')
FROM kai_gmail_connections c
WHERE p.user_id = c.user_id AND p.monitoring_enabled
  AND p.monitor_mail_generation IS NULL AND p.monitor_subject_sha256 IS NULL
  AND c.status = 'connected' AND c.revoked IS FALSE
  AND NULLIF(btrim(c.google_sub), '') IS NOT NULL
  AND 'https://www.googleapis.com/auth/gmail.readonly' = ANY(regexp_split_to_array(c.scope_csv, '[,[:space:]]+'))
  AND c.connected_at <= p.monitoring_enabled_at
  AND c.token_updated_at <= p.monitoring_enabled_at;

CREATE OR REPLACE FUNCTION reset_gmail_request_monitor(owner_id TEXT)
RETURNS VOID LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  UPDATE gmail_personal_information_request_preferences
  SET monitoring_enabled = FALSE, monitoring_enabled_at = NULL,
      monitoring_generation = monitoring_generation + 1,
      monitor_mail_generation = NULL, monitor_subject_sha256 = NULL,
      monitor_history_id = NULL, monitor_cursor = NULL, monitor_message_offset = 0,
      initial_inbox_scan_completed_at = NULL, initial_inbox_cursor = NULL,
      initial_inbox_backfill_completed_at = NULL, scan_lease_id = NULL,
      scan_lease_expires_at = NULL, last_scan_attempted_at = NULL,
      last_scan_completed_at = NULL, updated_at = NOW()
  WHERE user_id = owner_id;
  -- Retire rows in place. Older callers and Feed also require 'detected',
  -- so revoke that status. Preserve terminal outcomes and retention dates.
  UPDATE gmail_personal_information_requests
  SET monitor_retired = TRUE,
      status = CASE WHEN status = 'detected' THEN 'blocked' ELSE status END
  WHERE user_id = owner_id AND NOT monitor_retired;
  -- Scan fingerprints are grant-local deduplication state, not activity.
  DELETE FROM gmail_personal_information_request_scan_states WHERE user_id = owner_id;
END;
$$;

-- Never transfer uncertain legacy consent to whichever mailbox is connected now.
-- Include any retained activity after a rollback with monitoring disabled.
SELECT reset_gmail_request_monitor(user_id)
FROM (
  SELECT user_id FROM gmail_personal_information_request_preferences
  WHERE monitoring_enabled AND (monitor_mail_generation IS NULL OR monitor_subject_sha256 IS NULL)
  UNION
  SELECT w.user_id FROM gmail_personal_information_requests w
  WHERE NOT w.monitor_retired AND NOT EXISTS (
    SELECT 1 FROM gmail_personal_information_request_preferences p
    WHERE p.user_id = w.user_id AND p.monitoring_enabled
  )
) unbound;

ALTER TABLE gmail_personal_information_request_preferences
  DROP CONSTRAINT IF EXISTS gmail_request_monitor_grant_required,
  ADD CONSTRAINT gmail_request_monitor_grant_required CHECK (
    NOT monitoring_enabled OR (monitor_mail_generation IS NOT NULL
      AND monitor_subject_sha256 IS NOT NULL AND monitor_subject_sha256 ~ '^[a-f0-9]{64}$')
  );

-- Run after migration 442's BEFORE trigger rotates the read generation.
CREATE OR REPLACE FUNCTION invalidate_gmail_request_monitor()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'DELETE'
     OR NEW.google_sub IS DISTINCT FROM OLD.google_sub
     OR NEW.followup_read_generation IS DISTINCT FROM OLD.followup_read_generation
     OR NEW.status IS DISTINCT FROM OLD.status
     OR NEW.revoked IS DISTINCT FROM OLD.revoked THEN
    PERFORM reset_gmail_request_monitor(OLD.user_id);
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS gmail_request_monitor_grant ON kai_gmail_connections;
CREATE TRIGGER gmail_request_monitor_grant AFTER UPDATE OR DELETE ON kai_gmail_connections
  FOR EACH ROW EXECUTE FUNCTION invalidate_gmail_request_monitor();
