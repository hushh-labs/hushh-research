-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh

ALTER TABLE public.actor_profiles
  DROP CONSTRAINT IF EXISTS actor_profiles_stripe_identity_state_check;

DROP INDEX IF EXISTS public.actor_profiles_stripe_identity_session_idx;

ALTER TABLE public.actor_profiles
  DROP COLUMN IF EXISTS stripe_identity_session_id,
  DROP COLUMN IF EXISTS stripe_identity_mode,
  DROP COLUMN IF EXISTS stripe_identity_status,
  DROP COLUMN IF EXISTS stripe_identity_error_code,
  DROP COLUMN IF EXISTS stripe_identity_verified_at;
