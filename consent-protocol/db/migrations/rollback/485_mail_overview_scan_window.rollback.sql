-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- Rollback for migration 485: forget the shared Mail Overview look-back. The Overview then reads its
-- default window again and asks no one.

ALTER TABLE public.kai_gmail_connections
  DROP CONSTRAINT IF EXISTS kai_gmail_connections_overview_scan_window_check;

ALTER TABLE public.kai_gmail_connections
  DROP COLUMN IF EXISTS overview_scan_window_chosen_at,
  DROP COLUMN IF EXISTS overview_scan_window_account,
  DROP COLUMN IF EXISTS overview_scan_window_days;
