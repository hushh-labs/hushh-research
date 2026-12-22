-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- Additive Feed attention settings and favourites. Zero PII: only closed
-- category/subagent keys, HH:MM schedule strings, and owner-bound opaque digests.
CREATE TABLE IF NOT EXISTS feed_attention_settings (
  user_id TEXT PRIMARY KEY REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
  digest_times TEXT[] NOT NULL DEFAULT ARRAY['09:00','14:00','19:00'],
  quiet_hours_start TEXT CHECK(quiet_hours_start IS NULL OR quiet_hours_start ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  quiet_hours_end TEXT CHECK(quiet_hours_end IS NULL OR quiet_hours_end ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  focus_mode BOOLEAN NOT NULL DEFAULT FALSE,
  subagent_tiers JSONB NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(subagent_tiers)='object'),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS feed_attention_favourites (
  user_id TEXT NOT NULL REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
  scope_kind TEXT NOT NULL CHECK(scope_kind IN ('person','circle')),
  scope_key TEXT NOT NULL CHECK(length(scope_key) BETWEEN 1 AND 256),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(user_id, scope_kind, scope_key)
);

COMMENT ON TABLE feed_attention_settings IS 'Owner Feed attention schedule, quiet hours, focus mode, and per-subagent tier defaults. No names, content, or credentials.';
COMMENT ON TABLE feed_attention_favourites IS 'Owner-bound opaque digests for favourite people or circles used to populate the Following view and boost ranking.';
SELECT install_account_deletion_write_guards();
