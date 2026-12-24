-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- Additive first-touch campaign and landing attribution bound server-side at signup.
-- Zero PII: stores only sanitized campaign tags, referrer hostname, landing pathname,
-- and an optional link to one_referral_attributions.
CREATE TABLE IF NOT EXISTS one_signup_campaign_attributions (
  user_id TEXT PRIMARY KEY REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
  utm_source TEXT CHECK(utm_source IS NULL OR length(utm_source) BETWEEN 1 AND 100),
  utm_medium TEXT CHECK(utm_medium IS NULL OR length(utm_medium) BETWEEN 1 AND 100),
  utm_campaign TEXT CHECK(utm_campaign IS NULL OR length(utm_campaign) BETWEEN 1 AND 100),
  utm_content TEXT CHECK(utm_content IS NULL OR length(utm_content) BETWEEN 1 AND 100),
  utm_term TEXT CHECK(utm_term IS NULL OR length(utm_term) BETWEEN 1 AND 100),
  referrer_host TEXT CHECK(referrer_host IS NULL OR length(referrer_host) BETWEEN 1 AND 255),
  landing_route TEXT CHECK(landing_route IS NULL OR length(landing_route) BETWEEN 1 AND 256),
  referral_attribution_id UUID REFERENCES one_referral_attributions(id) ON DELETE SET NULL,
  first_seen_at TIMESTAMPTZ,
  bound_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT one_signup_campaign_attributions_has_signal CHECK (
    utm_source IS NOT NULL
    OR utm_medium IS NOT NULL
    OR utm_campaign IS NOT NULL
    OR utm_content IS NOT NULL
    OR utm_term IS NOT NULL
    OR referrer_host IS NOT NULL
    OR referral_attribution_id IS NOT NULL
  )
);

CREATE INDEX IF NOT EXISTS one_signup_campaign_attributions_source_campaign
  ON one_signup_campaign_attributions (utm_source, utm_campaign, bound_at DESC);

COMMENT ON TABLE one_signup_campaign_attributions IS
  'First-touch campaign and landing attribution bound once per user at account creation. No raw query tokens or PII.';

SELECT install_account_deletion_write_guards();
