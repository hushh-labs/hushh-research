-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hushh
--
-- Migration 488: Allow Circle-backed scheduled trip shares up to 720 hours
-- (30 days) on one_location_share_grants while keeping non-Circle timed
-- shares strictly bounded to 24 hours.

BEGIN;

ALTER TABLE one_location_share_grants
  DROP CONSTRAINT IF EXISTS one_location_share_grants_duration_contract;

ALTER TABLE one_location_share_grants
  ADD CONSTRAINT one_location_share_grants_duration_contract
    CHECK (
      (
        duration_mode = 'timed'
        AND duration_hours IS NOT NULL
        AND duration_hours > 0
        AND (
          duration_hours <= 24
          OR (source_circle_id IS NOT NULL AND duration_hours <= 720)
        )
        AND expires_at IS NOT NULL
      )
      OR (
        duration_mode = 'until_stopped'
        AND duration_hours IS NULL
        AND expires_at IS NULL
      )
    );

COMMENT ON CONSTRAINT one_location_share_grants_duration_contract
  ON one_location_share_grants IS
  'timed non-Circle shares stay <= 24h; Circle-backed trip shares allow up to 720h; until_stopped clears duration/expiry.';

COMMIT;
