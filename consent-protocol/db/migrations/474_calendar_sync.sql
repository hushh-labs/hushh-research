-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hushh
--
-- Migration 474: durable incremental Calendar sync (cursors and a time-fact index).
-- Durable incremental Calendar sync: one cursor per owner, account and calendar, and an
-- index of time facts and identifiers. No titles, descriptions, attendees, locations,
-- links or addresses are stored: the index answers "what changed and when", and the
-- live provider answers everything else.
CREATE TABLE IF NOT EXISTS calendar_sync_cursors (
  user_id TEXT NOT NULL REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
  account_id TEXT NOT NULL DEFAULT 'default',
  calendar_id TEXT NOT NULL,
  sync_token TEXT,
  generation BIGINT NOT NULL DEFAULT 1,
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'syncing', 'ready', 'failed', 'gone')),
  grant_digest TEXT,
  change_seq BIGINT NOT NULL DEFAULT 0,
  lease_until TIMESTAMPTZ,
  last_attempt_at TIMESTAMPTZ,
  last_success_at TIMESTAMPTZ,
  last_full_sync_at TIMESTAMPTZ,
  failure_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, account_id, calendar_id)
);
CREATE INDEX IF NOT EXISTS calendar_sync_cursors_due
  ON calendar_sync_cursors (last_attempt_at)
  WHERE state IN ('pending', 'ready', 'failed');

CREATE TABLE IF NOT EXISTS calendar_event_index (
  user_id TEXT NOT NULL REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
  account_id TEXT NOT NULL DEFAULT 'default',
  calendar_id TEXT NOT NULL,
  generation BIGINT NOT NULL,
  event_id TEXT NOT NULL,
  change_seq BIGINT NOT NULL,
  etag TEXT,
  provider_updated TIMESTAMPTZ,
  status TEXT NOT NULL,
  start_at TIMESTAMPTZ,
  end_at TIMESTAMPTZ,
  all_day BOOLEAN NOT NULL DEFAULT FALSE,
  time_zone TEXT,
  recurring_event_id TEXT,
  original_start TIMESTAMPTZ,
  is_recurring_master BOOLEAN NOT NULL DEFAULT FALSE,
  transparency TEXT,
  ical_uid_digest TEXT,
  PRIMARY KEY (user_id, account_id, calendar_id, generation, event_id)
);
CREATE INDEX IF NOT EXISTS calendar_event_index_changes
  ON calendar_event_index (user_id, account_id, calendar_id, change_seq);
CREATE INDEX IF NOT EXISTS calendar_event_index_window
  ON calendar_event_index (user_id, account_id, start_at, end_at)
  WHERE status <> 'cancelled';
COMMENT ON TABLE calendar_sync_cursors IS 'Provider sync cursor per owner, account and calendar; advanced only after every page is applied. Removed with the Google connection and on account deletion.';
COMMENT ON TABLE calendar_event_index IS 'Time facts and identifiers only: no titles, descriptions, attendees, locations or links. Removed with the Google connection and on account deletion.';
SELECT install_account_deletion_write_guards();
