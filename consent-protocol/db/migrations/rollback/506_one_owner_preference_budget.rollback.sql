-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- Revert the API first so no running writer depends on these fields.
ALTER TABLE vault_keys
    DROP COLUMN IF EXISTS one_write_minute,
    DROP COLUMN IF EXISTS one_write_count;
