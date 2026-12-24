-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
--
-- Rollback for migration 501: accept a referral as a row's only signal again.
-- Every row allowed by 501 also satisfies this wider rule. Removed referral-only
-- rows are not restored; one_referral_attributions still holds those referrals.

ALTER TABLE one_signup_campaign_attributions
  DROP CONSTRAINT IF EXISTS one_signup_campaign_attributions_has_signal;

ALTER TABLE one_signup_campaign_attributions
  ADD CONSTRAINT one_signup_campaign_attributions_has_signal CHECK (
    utm_source IS NOT NULL
    OR utm_medium IS NOT NULL
    OR utm_campaign IS NOT NULL
    OR utm_content IS NOT NULL
    OR utm_term IS NOT NULL
    OR referrer_host IS NOT NULL
    OR referral_attribution_id IS NOT NULL
  );
