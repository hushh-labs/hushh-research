-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
DO $$
BEGIN
  IF EXISTS(SELECT 1 FROM feed_attention_settings)
     OR EXISTS(SELECT 1 FROM feed_attention_favourites) THEN
    RAISE EXCEPTION 'feed_attention_settings_contains_state_disable_switch_and_retain_tables';
  END IF;
END $$;
DROP TABLE IF EXISTS feed_attention_favourites;
DROP TABLE IF EXISTS feed_attention_settings;
