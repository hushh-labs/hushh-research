-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- Rollback for migration 479: Context-aware Lifecycle & Unfinished-Work Reminder Emails.

DROP TRIGGER IF EXISTS one_lifecycle_email_reset ON one_product_activity_epochs;
DROP FUNCTION IF EXISTS public.reset_one_lifecycle_email_state();

DROP TRIGGER IF EXISTS one_lifecycle_email_preference_fence ON one_lifecycle_email_preferences;
DROP FUNCTION IF EXISTS public.fence_one_lifecycle_email_preference();

DROP TABLE IF EXISTS one_lifecycle_email_outbox;
DROP TABLE IF EXISTS one_workflow_resume_checkpoints;
DROP TABLE IF EXISTS one_lifecycle_email_preferences;
