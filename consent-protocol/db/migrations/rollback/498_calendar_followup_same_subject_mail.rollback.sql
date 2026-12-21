-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
BEGIN;

-- Stop affected monitors before withdrawing support for their grant.
LOCK TABLE calendar_email_followup_monitors IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM calendar_email_followup_monitors m
    JOIN kai_gmail_connections k ON k.user_id=m.user_id AND k.followup_read_generation=m.mail_generation
    WHERE m.enabled AND m.account_id <> 'default'
  ) THEN
    RAISE EXCEPTION 'Disable Calendar monitors using primary Mail on additional accounts before rollback';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION calendar_email_followup_grant_current(
  m calendar_email_followup_monitors
) RETURNS BOOLEAN LANGUAGE sql STABLE SET search_path=public,pg_temp AS $$
  SELECT CASE WHEN m.account_id = 'default' THEN EXISTS (
    SELECT 1 FROM google_provider_connections c
    JOIN google_service_grants g ON g.user_id=c.user_id AND g.provider='google'
      AND g.service='calendar'
    JOIN kai_gmail_connections k ON k.user_id=c.user_id
    WHERE c.user_id=m.user_id AND c.provider='google' AND c.status='connected'
      AND c.connected_at=m.calendar_connected_at
      AND c.provider_subject IS NOT NULL
      AND encode(digest(c.provider_subject,'sha256'),'hex')=m.provider_subject_sha256
      AND g.status='connected' AND g.xmin::text=m.calendar_grant_revision
      AND k.status='connected' AND k.revoked=FALSE AND k.google_sub=c.provider_subject
      AND k.followup_read_generation=m.mail_generation
      AND 'https://www.googleapis.com/auth/gmail.readonly' = ANY(
        regexp_split_to_array(k.scope_csv,'[ ,]+'))
  ) ELSE EXISTS (
    SELECT 1 FROM google_calendar_additional_accounts a
    WHERE a.user_id=m.user_id AND a.account_id=m.account_id
      AND a.status='connected' AND a.gmail_read_enabled=TRUE
      AND a.gmail_read_generation=m.mail_generation
      AND a.connected_at=m.calendar_connected_at
      AND encode(digest(a.provider_subject,'sha256'),'hex')=m.provider_subject_sha256
      AND 'https://www.googleapis.com/auth/gmail.readonly' = ANY(
        regexp_split_to_array(a.scope_csv,'[ ,]+'))
      AND ARRAY[
        'https://www.googleapis.com/auth/calendar.events.readonly',
        'https://www.googleapis.com/auth/calendar.events',
        'https://www.googleapis.com/auth/calendar.readonly',
        'https://www.googleapis.com/auth/calendar'
      ] && regexp_split_to_array(a.scope_csv,'[ ,]+')
      AND ARRAY[
        'https://www.googleapis.com/auth/calendar.freebusy',
        'https://www.googleapis.com/auth/calendar.events.freebusy',
        'https://www.googleapis.com/auth/calendar.readonly',
        'https://www.googleapis.com/auth/calendar'
      ] && regexp_split_to_array(a.scope_csv,'[ ,]+')
  ) END;
$$;

COMMIT;
