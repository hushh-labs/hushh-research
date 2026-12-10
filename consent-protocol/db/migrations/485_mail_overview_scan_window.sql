-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
--
-- Migration 485: how far back the shared Mail Overview looks, chosen once per owner and Google account.
--
-- The private pod path keeps this choice in its sealed per-mailbox ledger. A shared-hub owner has no
-- ledger, so the choice lives on the owner's own connection row, which account deletion already removes.
-- Additive only: three nullable columns and a check.
--
-- * overview_scan_window_days: 1, 7, 30 or 90, or 21 for a mailbox that was read before the choice existed.
-- * overview_scan_window_account: the Google account (google_sub) the choice was made for. Connecting a
--   different account is a different mailbox and asks again.
-- * overview_scan_window_chosen_at: when the owner chose. NULL for the 21-day legacy window, which the
--   owner was never asked about and is never asked about.

ALTER TABLE public.kai_gmail_connections
  ADD COLUMN IF NOT EXISTS overview_scan_window_days SMALLINT,
  ADD COLUMN IF NOT EXISTS overview_scan_window_account TEXT,
  ADD COLUMN IF NOT EXISTS overview_scan_window_chosen_at TIMESTAMPTZ;

ALTER TABLE public.kai_gmail_connections
  DROP CONSTRAINT IF EXISTS kai_gmail_connections_overview_scan_window_check;

ALTER TABLE public.kai_gmail_connections
  ADD CONSTRAINT kai_gmail_connections_overview_scan_window_check
  CHECK (
    overview_scan_window_days IS NULL
    OR (
      overview_scan_window_days IN (1, 7, 21, 30, 90)
      AND overview_scan_window_account IS NOT NULL
      AND char_length(overview_scan_window_account) BETWEEN 1 AND 256
      AND (overview_scan_window_days = 21) = (overview_scan_window_chosen_at IS NULL)
    )
  );

-- A mailbox connected before this migration was already read over 21 days. It keeps that window and is
-- never asked.
--
-- An owner whose account deletion is in progress is left alone. Migration 418 makes that owner's
-- connection row read-only to everything except the provider refresh it tracks (the trigger refuses any
-- other change with "provider cleanup retains credential custody"), and an account being erased has no
-- Overview to open, so there is nothing to record for it. Without this the first UAT database that held
-- such an owner stopped the whole release.
DO $backfill$
BEGIN
  IF to_regprocedure('public.account_provider_cleanup_pending(text)') IS NULL THEN
    UPDATE public.kai_gmail_connections
       SET overview_scan_window_days = 21,
           overview_scan_window_account = google_sub,
           overview_scan_window_chosen_at = NULL
     WHERE overview_scan_window_days IS NULL
       AND google_sub IS NOT NULL
       AND char_length(google_sub) BETWEEN 1 AND 256;
  ELSE
    UPDATE public.kai_gmail_connections
       SET overview_scan_window_days = 21,
           overview_scan_window_account = google_sub,
           overview_scan_window_chosen_at = NULL
     WHERE overview_scan_window_days IS NULL
       AND google_sub IS NOT NULL
       AND char_length(google_sub) BETWEEN 1 AND 256
       AND NOT public.account_provider_cleanup_pending(user_id);
  END IF;
END
$backfill$;
