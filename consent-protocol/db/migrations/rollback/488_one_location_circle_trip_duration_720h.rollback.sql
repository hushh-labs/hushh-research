-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hushh
--
-- Rollback for migration 488: restore the 24-hour timed ceiling on
-- one_location_share_grants after expiring/clamping any >24h rows.

BEGIN;

UPDATE one_location_share_grants
SET status = 'revoked',
    revoked_at = COALESCE(revoked_at, NOW()),
    duration_hours = 24,
    updated_at = NOW()
WHERE duration_mode = 'timed'
  AND duration_hours > 24;

ALTER TABLE one_location_share_grants
  DROP CONSTRAINT IF EXISTS one_location_share_grants_duration_contract;

ALTER TABLE one_location_share_grants
  ADD CONSTRAINT one_location_share_grants_duration_contract
    CHECK (
      (
        duration_mode = 'timed'
        AND duration_hours IS NOT NULL
        AND duration_hours > 0
        AND duration_hours <= 24
        AND expires_at IS NOT NULL
      )
      OR (
        duration_mode = 'until_stopped'
        AND duration_hours IS NULL
        AND expires_at IS NULL
      )
    );

COMMIT;
