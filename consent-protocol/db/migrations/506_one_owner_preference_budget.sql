-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- Additive only. No backfill. The counter follows the vault's erasure lifecycle.
ALTER TABLE vault_keys
    ADD COLUMN IF NOT EXISTS one_write_minute BIGINT,
    ADD COLUMN IF NOT EXISTS one_write_count INTEGER;
