-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- Additive presentation state. No source event, consent or receipt is changed.
CREATE TABLE IF NOT EXISTS feed_attention_runtime (
  feature TEXT PRIMARY KEY CHECK(feature='attention_v1'),
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  revision BIGINT NOT NULL DEFAULT 1 CHECK(revision>0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO feed_attention_runtime(feature) VALUES('attention_v1') ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS feed_attention_activations (
  user_id TEXT PRIMARY KEY REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS feed_attention_case_state (
  user_id TEXT NOT NULL REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
  case_id TEXT NOT NULL CHECK(case_id ~ '^[a-f0-9]{64}$'),
  seen_version TEXT CHECK(seen_version ~ '^[a-f0-9]{64}$'),
  dismissed_version TEXT CHECK(dismissed_version ~ '^[a-f0-9]{64}$'),
  snoozed_until TIMESTAMPTZ,
  revision BIGINT NOT NULL DEFAULT 1 CHECK(revision>0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(user_id,case_id)
);
CREATE TABLE IF NOT EXISTS feed_attention_preferences (
  user_id TEXT NOT NULL REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN('mute_person','mute_category','not_interested')),
  scope_key TEXT NOT NULL CHECK(length(scope_key) BETWEEN 1 AND 256),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(user_id,kind,scope_key)
);
COMMENT ON TABLE feed_attention_runtime IS 'UAT-only presentation kill switch; no public write endpoint. Missing/off/untrusted deployment identity selects the legacy reader. Operator sets enabled=false for rollback without deleting source records.';
COMMENT ON TABLE feed_attention_activations IS 'Default-empty UAT attention activation list. Global switch and authenticated owner membership are both required. No public write endpoint; account deletion cascades membership only.';
COMMENT ON TABLE feed_attention_case_state IS 'Owner-scoped presentation hashes and timestamps only. Dismissal, seen and snooze never mutate source records, access, delivery, payment, preferences or proof search.';
COMMENT ON TABLE feed_attention_preferences IS 'Explicit owner Feed presentation preferences: closed category/type identifiers or owner-bound opaque person digest. No names, coordinates, content, credentials or financial values.';
SELECT install_account_deletion_write_guards();
