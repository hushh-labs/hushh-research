-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hushh
-- Owner-scoped schedules, event types, reservations and one-time review receipts.
-- All content (including link and guest capabilities) is authenticated ciphertext.
CREATE TABLE IF NOT EXISTS calendar_booking_records (
    user_id TEXT NOT NULL REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('schedule','link','reservation','review')),
    record_id TEXT NOT NULL,
    sealed TEXT NOT NULL,
    retire_at TIMESTAMPTZ,
    PRIMARY KEY (user_id, kind, record_id)
);
CREATE INDEX IF NOT EXISTS calendar_booking_retirement ON calendar_booking_records (retire_at)
    WHERE retire_at IS NOT NULL;

DO $$
BEGIN
  IF to_regprocedure('install_account_deletion_write_guards()') IS NOT NULL THEN
    PERFORM install_account_deletion_write_guards();
  END IF;
END $$;
