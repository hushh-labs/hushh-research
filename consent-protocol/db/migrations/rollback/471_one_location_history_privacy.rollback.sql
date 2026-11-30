-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hushh
-- Rollback for 471_one_location_history_privacy.sql

ALTER TABLE public.one_location_account_settings
  DROP COLUMN IF EXISTS never_share_location_history;
