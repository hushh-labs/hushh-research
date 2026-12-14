-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
--
-- Migration 488: Information Subscriptions
--
-- The Information Subscription object. Until now the only flow primitive was
-- a single-scope, expiring, revocable consent token recorded in
-- consent_audit; product language called that a subscription, but nothing
-- bound the four parts of a grant (piece of information, scope, term, price)
-- into one durable object with a lifecycle.
--
-- This table is that object. It is issued under an existing consent grant
-- (consent_request_id references the grant's consent_audit request lineage)
-- and backed by the existing token primitive (consent_token). It adds no
-- columns to any connection table: a connection still carries no scopes, and
-- ownership of the information never transfers; the owner is fixed at
-- creation and can only end the flow, never hand it over.
--
-- Every lifecycle transition (create, renew, revoke, expire) and every
-- authorized flow is written to consent_audit by the service layer with the
-- subscription id in the audit metadata, so the owner's transparency report
-- is a read of the ledger, not a second record.

CREATE TABLE IF NOT EXISTS public.information_subscriptions (
  subscription_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

  -- The owner. Set at creation; no transition changes it.
  owner_user_id TEXT NOT NULL,

  -- The subscriber: the agent or person whose work the flow serves.
  subscriber_id TEXT NOT NULL,

  -- The four-part grant: piece, scope, term (cadence plus boundaries), price.
  piece_ref TEXT NOT NULL,
  scope TEXT NOT NULL,
  cadence TEXT NOT NULL,
  term_starts_at TIMESTAMPTZ NOT NULL,
  term_ends_at TIMESTAMPTZ NOT NULL,
  price_amount_cents BIGINT NOT NULL,
  price_currency TEXT NOT NULL DEFAULT 'USD',

  -- The existing consent grant this subscription was issued under, and the
  -- existing consent token that backs the flow.
  consent_request_id TEXT NOT NULL,
  consent_token TEXT,

  status TEXT NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  revoked_at TIMESTAMPTZ,
  expired_at TIMESTAMPTZ,

  CONSTRAINT information_subscriptions_owner_neq_subscriber
    CHECK (owner_user_id <> subscriber_id),
  CONSTRAINT information_subscriptions_cadence_check
    CHECK (cadence IN ('once', 'per_second', 'hourly', 'daily', 'weekly', 'monthly')),
  CONSTRAINT information_subscriptions_term_check
    CHECK (term_ends_at > term_starts_at),
  CONSTRAINT information_subscriptions_price_check
    CHECK (price_amount_cents >= 0),
  CONSTRAINT information_subscriptions_currency_check
    CHECK (price_currency ~ '^[A-Z]{3}$'),
  CONSTRAINT information_subscriptions_status_check
    CHECK (status IN ('active', 'revoked', 'expired')),
  CONSTRAINT information_subscriptions_revoked_at_consistency
    CHECK ((status = 'revoked') = (revoked_at IS NOT NULL)),
  CONSTRAINT information_subscriptions_expired_at_consistency
    CHECK ((status = 'expired') = (expired_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_information_subscriptions_owner_created
  ON public.information_subscriptions (owner_user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_information_subscriptions_subscriber_status
  ON public.information_subscriptions (subscriber_id, status, updated_at DESC);

-- The expiry sweep only ever scans live subscriptions whose term has ended.
CREATE INDEX IF NOT EXISTS idx_information_subscriptions_expiry_sweep
  ON public.information_subscriptions (term_ends_at)
  WHERE status = 'active';

-- One live subscription per owner, piece, subscriber and scope. A changed
-- grant part is a new subscription only once the old one has ended.
CREATE UNIQUE INDEX IF NOT EXISTS ux_information_subscriptions_live_grant
  ON public.information_subscriptions (owner_user_id, piece_ref, subscriber_id, scope)
  WHERE status = 'active';

ALTER TABLE public.information_subscriptions ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE public.information_subscriptions IS
  'One piece of information flowing to one subscriber under one four-part owner grant (piece, scope, term, price). Issued under a consent_audit grant and backed by a consent token. Ownership never transfers.';
