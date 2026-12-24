-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
DO $$
BEGIN
  IF EXISTS(SELECT 1 FROM one_signup_campaign_attributions) THEN
    RAISE EXCEPTION 'one_signup_campaign_attributions_contains_state_retain_table';
  END IF;
END $$;
DROP TABLE IF EXISTS one_signup_campaign_attributions;
