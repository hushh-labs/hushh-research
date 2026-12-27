-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- The owner key supports account deletion. Conversation keys stay hashed.
CREATE TABLE IF NOT EXISTS connection_request_budgets (
    bucket text PRIMARY KEY,
    user_id text NOT NULL,
    window_start timestamptz NOT NULL,
    used integer NOT NULL CHECK (used > 0)
);
CREATE INDEX IF NOT EXISTS connection_request_budgets_owner
    ON connection_request_budgets (user_id);
CREATE INDEX IF NOT EXISTS connection_request_budgets_expiry
    ON connection_request_budgets (window_start);

-- Refuse late counter writes for accounts that have already been deleted.
SELECT public.install_account_deletion_write_guards();
