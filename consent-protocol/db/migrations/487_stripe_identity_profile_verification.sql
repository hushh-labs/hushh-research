-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
--
-- One current Stripe Identity attempt per owner. The profile lifecycle owns
-- erasure of the local reference. Document and biometric data stay with Stripe.

ALTER TABLE public.actor_profiles
  ADD COLUMN IF NOT EXISTS stripe_identity_session_id TEXT,
  ADD COLUMN IF NOT EXISTS stripe_identity_mode TEXT,
  ADD COLUMN IF NOT EXISTS stripe_identity_status TEXT,
  ADD COLUMN IF NOT EXISTS stripe_identity_error_code TEXT,
  ADD COLUMN IF NOT EXISTS stripe_identity_verified_at TIMESTAMPTZ;

ALTER TABLE public.actor_profiles
  DROP CONSTRAINT IF EXISTS actor_profiles_stripe_identity_state_check;

ALTER TABLE public.actor_profiles
  ADD CONSTRAINT actor_profiles_stripe_identity_state_check CHECK (
    (
      stripe_identity_session_id IS NULL
      AND stripe_identity_mode IS NULL
      AND stripe_identity_status IS NULL
      AND stripe_identity_error_code IS NULL
      AND stripe_identity_verified_at IS NULL
    ) OR (
      stripe_identity_session_id IS NOT NULL
      AND stripe_identity_session_id ~ '^vs_[A-Za-z0-9]+$'
      AND stripe_identity_mode IS NOT NULL
      AND stripe_identity_mode IN ('test', 'live')
      AND stripe_identity_status IS NOT NULL
      AND stripe_identity_status IN ('requires_input', 'processing', 'verified', 'canceled')
      AND (stripe_identity_status = 'verified') = (stripe_identity_verified_at IS NOT NULL)
      AND (stripe_identity_error_code IS NULL OR stripe_identity_status = 'requires_input')
    )
  );

CREATE UNIQUE INDEX IF NOT EXISTS actor_profiles_stripe_identity_session_idx
  ON public.actor_profiles (stripe_identity_mode, stripe_identity_session_id)
  WHERE stripe_identity_session_id IS NOT NULL;
