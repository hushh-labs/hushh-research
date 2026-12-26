-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- One counter per hashed owner or conversation and operation. No people or queries.
CREATE TABLE IF NOT EXISTS connection_request_budgets (
    bucket text PRIMARY KEY,
    window_start timestamptz NOT NULL,
    used integer NOT NULL CHECK (used > 0)
);
CREATE INDEX IF NOT EXISTS connection_request_budgets_expiry
    ON connection_request_budgets (window_start);
