-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- The owner's "Clear history" mark. Presentation-only: History hides finished
-- entries that ended by this time, on every device. No consent, sharing or
-- audit record is changed or removed. A nullable column adds no table rewrite,
-- and account deletion already removes the profile row.
ALTER TABLE actor_profiles
  ADD COLUMN IF NOT EXISTS consent_history_cleared_at TIMESTAMPTZ;
COMMENT ON COLUMN actor_profiles.consent_history_cleared_at IS
  'When the owner last cleared their consent History view. Hides finished entries only; never deletes a record or changes access.';
