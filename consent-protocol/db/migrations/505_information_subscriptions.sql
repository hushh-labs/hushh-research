-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- Information Subscriptions: one owner-granted flow of one piece of
-- information to one subscriber, for a stated scope, term (with cadence),
-- and price, issued under an existing consent grant and backed by a consent
-- token. Every lifecycle transition is written to consent_audit by the
-- service. The connection layer is not touched: a connection carries no
-- scopes. Additive and idempotent.

CREATE TABLE IF NOT EXISTS public.information_subscriptions (
  subscription_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id TEXT NOT NULL,
  subscriber_id TEXT NOT NULL,
  piece_ref TEXT NOT NULL,
  scope TEXT NOT NULL,
  cadence TEXT NOT NULL,
  term_starts_at TIMESTAMPTZ NOT NULL,
  term_ends_at TIMESTAMPTZ NOT NULL,
  price_amount_cents BIGINT NOT NULL,
  price_currency TEXT NOT NULL,
  consent_request_id TEXT NOT NULL,
  consent_token TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  revoked_at TIMESTAMPTZ,
  expired_at TIMESTAMPTZ,
  CONSTRAINT information_subscriptions_owner_neq_subscriber
    CHECK (owner_user_id <> subscriber_id),
  CONSTRAINT information_subscriptions_grant_parts_present
    CHECK (
      btrim(owner_user_id) <> ''
      AND btrim(subscriber_id) <> ''
      AND btrim(piece_ref) <> ''
      AND btrim(scope) <> ''
      AND btrim(consent_request_id) <> ''
      AND btrim(consent_token) <> ''
    ),
  CONSTRAINT information_subscriptions_cadence_check
    CHECK (cadence IN ('once', 'per_second', 'hourly', 'daily', 'weekly', 'monthly')),
  CONSTRAINT information_subscriptions_term_order
    CHECK (term_ends_at > term_starts_at),
  CONSTRAINT information_subscriptions_price_range
    CHECK (price_amount_cents BETWEEN 0 AND 100000000),
  CONSTRAINT information_subscriptions_price_currency_iso
    CHECK (price_currency ~ '^[A-Z]{3}$'),
  CONSTRAINT information_subscriptions_status_check
    CHECK (status IN ('active', 'revoked', 'expired')),
  CONSTRAINT information_subscriptions_revoked_at_consistency
    CHECK ((status = 'revoked') = (revoked_at IS NOT NULL)),
  CONSTRAINT information_subscriptions_expired_at_consistency
    CHECK (
      (status = 'active' AND expired_at IS NULL)
      OR (status = 'expired' AND expired_at IS NOT NULL)
      OR status = 'revoked'
    )
);

CREATE INDEX IF NOT EXISTS idx_information_subscriptions_owner_created
  ON public.information_subscriptions (owner_user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_information_subscriptions_active_term_end
  ON public.information_subscriptions (term_ends_at)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_information_subscriptions_subscriber_status
  ON public.information_subscriptions (subscriber_id, status, updated_at DESC);

ALTER TABLE public.information_subscriptions ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF to_regprocedure('public.install_account_deletion_write_guards()') IS NOT NULL THEN
    PERFORM public.install_account_deletion_write_guards();
  END IF;
END $$;

-- A subscriber can be a person's account, and account deletion erases its rows
-- on both sides. The shared installer guards only columns named like user_id,
-- so subscriber_id gets the same deletion guard under its own trigger names.
DO $$
BEGIN
  IF to_regprocedure('public.reject_deleted_account_identity_write()') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_reject_deleted_subscriber_insert
      ON public.information_subscriptions;
    CREATE TRIGGER trg_reject_deleted_subscriber_insert
      BEFORE INSERT ON public.information_subscriptions
      FOR EACH ROW
      EXECUTE FUNCTION public.reject_deleted_account_identity_write('subscriber_id');
    DROP TRIGGER IF EXISTS trg_reject_deleted_subscriber_reference_update
      ON public.information_subscriptions;
    CREATE TRIGGER trg_reject_deleted_subscriber_reference_update
      BEFORE UPDATE OF subscriber_id ON public.information_subscriptions
      FOR EACH ROW
      EXECUTE FUNCTION public.reject_deleted_account_identity_write('subscriber_id');
  END IF;
END $$;
