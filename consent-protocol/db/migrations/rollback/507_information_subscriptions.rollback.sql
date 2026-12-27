-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- Destructive rollback for 507_information_subscriptions.sql.
-- Stop users of this table, reconcile active grants and verify a backup first.
-- Reapplying the migration only recreates the schema.

DROP TABLE IF EXISTS public.information_subscriptions;
