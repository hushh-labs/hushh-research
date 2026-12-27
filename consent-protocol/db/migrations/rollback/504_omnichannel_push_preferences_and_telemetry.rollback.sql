-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- Rollback for migration 504: Omnichannel Push Notification Preferences & Telemetry.

DROP TRIGGER IF EXISTS one_push_notification_preference_fence ON one_push_notification_preferences;
DROP FUNCTION IF EXISTS public.fence_one_push_notification_preference();

DROP TABLE IF EXISTS one_push_engagement_ledger;
DROP TABLE IF EXISTS one_proactive_push_outbox;
DROP TABLE IF EXISTS one_user_engagement_state;
DROP TABLE IF EXISTS one_push_notification_preferences;

ALTER TABLE user_push_installations
  DROP COLUMN IF EXISTS time_zone;
