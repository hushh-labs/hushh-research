-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
--
-- Migration 501: Keep account deletion independent of campaign attribution.
--
-- Migration 500 accepted referral_attribution_id as a row's only signal, while its
-- foreign key clears that column when the referral is deleted. A row must now carry
-- its own campaign or referrer signal, so clearing the referral always succeeds.
-- Referral-only rows repeat what one_referral_attributions already records.

ALTER TABLE one_signup_campaign_attributions
  DROP CONSTRAINT IF EXISTS one_signup_campaign_attributions_has_signal;

DELETE FROM one_signup_campaign_attributions
 WHERE utm_source IS NULL
   AND utm_medium IS NULL
   AND utm_campaign IS NULL
   AND utm_content IS NULL
   AND utm_term IS NULL
   AND referrer_host IS NULL;

ALTER TABLE one_signup_campaign_attributions
  ADD CONSTRAINT one_signup_campaign_attributions_has_signal CHECK (
    utm_source IS NOT NULL
    OR utm_medium IS NOT NULL
    OR utm_campaign IS NOT NULL
    OR utm_content IS NOT NULL
    OR utm_term IS NOT NULL
    OR referrer_host IS NOT NULL
  );
