-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hushh
--
-- Migration 473: temporary private busy holds for approved alternative meeting times.
-- Temporary private busy holds for approved alternative meeting times.
-- Identifiers, times and states only: no titles, guest or organizer addresses
-- (a digest recognises the organizer), messages, drafts or credentials.
CREATE TABLE IF NOT EXISTS calendar_holds (
  hold_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
  account_id TEXT NOT NULL DEFAULT 'default',
  calendar_id TEXT NOT NULL,
  provider_event_id TEXT NOT NULL,
  source_calendar_id TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  organizer_hash TEXT NOT NULL,
  start_at TIMESTAMPTZ NOT NULL,
  end_at TIMESTAMPTZ NOT NULL,
  review_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'creating'
    CHECK (state IN ('creating', 'active', 'releasing', 'uncertain', 'released', 'expired', 'confirmed', 'failed')),
  state_reason TEXT,
  confirmed_event_id TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  settled_at TIMESTAMPTZ,
  CONSTRAINT calendar_holds_time_order CHECK (end_at > start_at),
  CONSTRAINT calendar_holds_review_once UNIQUE (user_id, review_id)
);
CREATE INDEX IF NOT EXISTS calendar_holds_due
  ON calendar_holds (expires_at)
  WHERE state IN ('creating', 'active', 'releasing', 'uncertain');
CREATE INDEX IF NOT EXISTS calendar_holds_owner ON calendar_holds (user_id, account_id, state);
COMMENT ON TABLE calendar_holds IS 'Temporary private busy holds for offered meeting times: ids, times and states only. One row per approved review; removed on account deletion.';
SELECT install_account_deletion_write_guards();
