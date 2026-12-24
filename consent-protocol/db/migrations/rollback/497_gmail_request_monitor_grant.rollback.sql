-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- A rollback cannot safely carry active authorizations into an unbound monitor.
LOCK TABLE kai_gmail_connections IN SHARE ROW EXCLUSIVE MODE;
SELECT reset_gmail_request_monitor(user_id)
FROM gmail_personal_information_request_preferences WHERE monitoring_enabled;
DROP TRIGGER IF EXISTS gmail_request_monitor_grant ON kai_gmail_connections;
DROP FUNCTION IF EXISTS invalidate_gmail_request_monitor();
DROP FUNCTION IF EXISTS reset_gmail_request_monitor(TEXT);
-- Leave pending work blocked. A rollback must never reauthorize a stale reply.
ALTER TABLE gmail_personal_information_requests DROP COLUMN IF EXISTS monitor_retired;
ALTER TABLE gmail_personal_information_request_preferences
  DROP CONSTRAINT IF EXISTS gmail_request_monitor_grant_required,
  DROP COLUMN IF EXISTS monitor_mail_generation,
  DROP COLUMN IF EXISTS monitor_subject_sha256;
