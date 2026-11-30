-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hushh
--
-- Migration 471: Owner-level location history sharing privacy posture (LOC-044 / US-304).
-- Persists an explicit "never share location history" flag on
-- one_location_account_settings (default FALSE for backwards compatibility).

ALTER TABLE public.one_location_account_settings
  ADD COLUMN IF NOT EXISTS never_share_location_history BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN public.one_location_account_settings.never_share_location_history IS
  'When TRUE, prevents any location sharing history export outside owner-only private inspection.';
