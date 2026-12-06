-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- Open-ended request multi-round counter-offer negotiation, hussh Coin hybrid
-- wallet escrow, unified reply format, dedicated not_found status, owner
-- steering / linked browser task metadata, and system_push_outbox support.
-- Additive, idempotent, replay-safe expansion on top of 469 & 474.

ALTER TABLE pkm_answer_requests
  ADD COLUMN IF NOT EXISTS negotiation_state TEXT NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS negotiation_round INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS negotiation_history JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS agreed_amount_cents INTEGER,
  ADD COLUMN IF NOT EXISTS escrow_id UUID,
  ADD COLUMN IF NOT EXISTS owner_steering_prompt TEXT,
  ADD COLUMN IF NOT EXISTS linked_browser_task_id TEXT,
  ADD COLUMN IF NOT EXISTS not_found_reason TEXT;

DO $$
DECLARE
  con_name TEXT;
BEGIN
  -- Extend status CHECK constraint to include 'not_found' (zero-charge close).
  -- Skip when an equal or broader named constraint is already installed so replay never narrows.
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    WHERE c.conrelid = 'public.pkm_answer_requests'::regclass
      AND c.contype = 'c'
      AND c.conname = 'pkm_answer_requests_status_check'
      AND pg_get_constraintdef(c.oid) LIKE '%not_found%'
  ) THEN
    FOR con_name IN
      SELECT c.conname
      FROM pg_constraint c
      WHERE c.conrelid = 'public.pkm_answer_requests'::regclass
        AND c.contype = 'c'
        AND pg_get_constraintdef(c.oid) LIKE '%awaiting_owner_engagement%'
        AND pg_get_constraintdef(c.oid) LIKE '%pending_resolution%'
    LOOP
      EXECUTE format('ALTER TABLE public.pkm_answer_requests DROP CONSTRAINT %I', con_name);
    END LOOP;

    ALTER TABLE public.pkm_answer_requests
      DROP CONSTRAINT IF EXISTS pkm_answer_requests_status_check;

    ALTER TABLE public.pkm_answer_requests
      ADD CONSTRAINT pkm_answer_requests_status_check CHECK (status IN (
        'awaiting_owner_engagement', 'pending_resolution', 'awaiting_owner',
        'approved', 'declined', 'answering', 'answered', 'not_found',
        'expired', 'cancelled'
      ));
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    WHERE c.conrelid = 'public.pkm_answer_requests'::regclass
      AND c.contype = 'c'
      AND c.conname = 'pkm_answer_requests_negotiation_state_check'
      AND pg_get_constraintdef(c.oid) LIKE '%countered_by_requester%'
  ) THEN
    ALTER TABLE public.pkm_answer_requests
      DROP CONSTRAINT IF EXISTS pkm_answer_requests_negotiation_state_check;

    ALTER TABLE public.pkm_answer_requests
      ADD CONSTRAINT pkm_answer_requests_negotiation_state_check CHECK (
        negotiation_state IN (
          'none', 'proposed', 'countered_by_owner', 'countered_by_requester',
          'accepted', 'declined'
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    WHERE c.conrelid = 'public.pkm_answer_requests'::regclass
      AND c.contype = 'c'
      AND c.conname = 'pkm_answer_requests_negotiation_round_check'
  ) THEN
    ALTER TABLE public.pkm_answer_requests
      ADD CONSTRAINT pkm_answer_requests_negotiation_round_check CHECK (
        negotiation_round >= 0 AND negotiation_round <= 20
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    WHERE c.conrelid = 'public.pkm_answer_requests'::regclass
      AND c.contype = 'c'
      AND c.conname = 'pkm_answer_requests_negotiation_history_check'
  ) THEN
    ALTER TABLE public.pkm_answer_requests
      ADD CONSTRAINT pkm_answer_requests_negotiation_history_check CHECK (
        jsonb_typeof(negotiation_history) = 'array'
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    WHERE c.conrelid = 'public.pkm_answer_requests'::regclass
      AND c.contype = 'c'
      AND c.conname = 'pkm_answer_requests_agreed_amount_cents_check'
  ) THEN
    ALTER TABLE public.pkm_answer_requests
      ADD CONSTRAINT pkm_answer_requests_agreed_amount_cents_check CHECK (
        agreed_amount_cents IS NULL
        OR agreed_amount_cents = 0
        OR (agreed_amount_cents BETWEEN 100 AND 50000 AND agreed_amount_cents % 100 = 0)
      );
  END IF;

  -- Align offered_amount_cents ceiling with active whole-dollar answer pricing
  -- when newly inserted while preserving any historical rows gracefully via NOT VALID.
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    WHERE c.conrelid = 'public.pkm_answer_requests'::regclass
      AND c.contype = 'c'
      AND c.conname = 'pkm_answer_requests_offered_amount_cents_check'
      AND pg_get_constraintdef(c.oid) LIKE '%50000%'
  ) THEN
    ALTER TABLE public.pkm_answer_requests
      DROP CONSTRAINT IF EXISTS pkm_answer_requests_offered_amount_cents_check;

    ALTER TABLE public.pkm_answer_requests
      ADD CONSTRAINT pkm_answer_requests_offered_amount_cents_check CHECK (
        offered_amount_cents IS NULL
        OR offered_amount_cents = 0
        OR (offered_amount_cents BETWEEN 100 AND 50000 AND offered_amount_cents % 100 = 0)
      ) NOT VALID;
  END IF;

  -- Allow unified_reply (composed text + optional encrypted file/artifact).
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    WHERE c.conrelid = 'public.pkm_answer_deliveries'::regclass
      AND c.contype = 'c'
      AND c.conname = 'pkm_answer_deliveries_source_kind_check'
      AND pg_get_constraintdef(c.oid) LIKE '%unified_reply%'
  ) THEN
    ALTER TABLE public.pkm_answer_deliveries
      DROP CONSTRAINT IF EXISTS pkm_answer_deliveries_source_kind_check;

    ALTER TABLE public.pkm_answer_deliveries
      ADD CONSTRAINT pkm_answer_deliveries_source_kind_check CHECK (
        source_kind IN ('pkm_answer', 'vault_blob', 'unified_reply')
      );
  END IF;

  -- Extend append-only hussh Coin (legacy hashcoin_ledger_entries) kinds for escrow.
  IF to_regclass('public.hashcoin_ledger_entries') IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1
      FROM pg_constraint c
      WHERE c.conrelid = 'public.hashcoin_ledger_entries'::regclass
        AND c.contype = 'c'
        AND c.conname = 'hashcoin_ledger_entry_kinds_check'
        AND pg_get_constraintdef(c.oid) LIKE '%escrow_hold%'
    ) THEN
      ALTER TABLE public.hashcoin_ledger_entries
        DROP CONSTRAINT IF EXISTS hashcoin_ledger_entry_kinds_check;
      ALTER TABLE public.hashcoin_ledger_entries
        ADD CONSTRAINT hashcoin_ledger_entry_kinds_check CHECK (entry_kind IN (
          'earning', 'sandbox_earning', 'reversal', 'sandbox_reversal',
          'redemption', 'redemption_reversal',
          'escrow_hold', 'escrow_release', 'escrow_refund'
        ));
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM pg_constraint c
      WHERE c.conrelid = 'public.hashcoin_ledger_entries'::regclass
        AND c.contype = 'c'
        AND c.conname = 'hashcoin_ledger_entry_sign_check'
        AND pg_get_constraintdef(c.oid) LIKE '%escrow_hold%'
    ) THEN
      ALTER TABLE public.hashcoin_ledger_entries
        DROP CONSTRAINT IF EXISTS hashcoin_ledger_entry_sign_check;
      ALTER TABLE public.hashcoin_ledger_entries
        ADD CONSTRAINT hashcoin_ledger_entry_sign_check CHECK (
          (entry_kind IN (
            'earning', 'sandbox_earning', 'redemption_reversal',
            'escrow_release', 'escrow_refund'
          ) AND amount_coins > 0)
          OR (entry_kind IN (
            'reversal', 'sandbox_reversal', 'redemption', 'escrow_hold'
          ) AND amount_coins < 0)
        );
    END IF;
  END IF;

  -- Register answer_request in durable zero-PII system_push_outbox.
  IF to_regclass('public.system_push_outbox') IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1
      FROM pg_constraint c
      WHERE c.conrelid = 'public.system_push_outbox'::regclass
        AND c.contype = 'c'
        AND c.conname = 'system_push_outbox_source_kind_check'
        AND pg_get_constraintdef(c.oid) LIKE '%answer_request%'
    ) THEN
      ALTER TABLE public.system_push_outbox
        DROP CONSTRAINT IF EXISTS system_push_outbox_source_kind_check;
      ALTER TABLE public.system_push_outbox
        ADD CONSTRAINT system_push_outbox_source_kind_check CHECK (
          source_kind IN (
            'share', 'location_request', 'circle_member',
            'connection_request', 'calendar_email_followup', 'answer_request'
          )
        );
    END IF;
  END IF;
END $$;

-- Hybrid hussh Coin wallet escrow ledger binding one request to held coins
-- (1 hussh Coin = 1 USD cent) plus optional Stripe Checkout shortfall reference.
CREATE TABLE IF NOT EXISTS public.hussh_coin_escrows (
  escrow_id UUID PRIMARY KEY,
  request_id UUID NOT NULL REFERENCES public.pkm_answer_requests(request_id) ON DELETE CASCADE,
  requester_user_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  stripe_mode TEXT NOT NULL DEFAULT 'test' CHECK (stripe_mode IN ('test', 'live')),
  amount_coins BIGINT NOT NULL CHECK (amount_coins >= 100 AND amount_coins <= 50000),
  wallet_funded_coins BIGINT NOT NULL DEFAULT 0 CHECK (wallet_funded_coins >= 0),
  stripe_funded_coins BIGINT NOT NULL DEFAULT 0 CHECK (stripe_funded_coins >= 0),
  status TEXT NOT NULL DEFAULT 'held' CHECK (status IN ('held', 'released', 'refunded', 'cancelled')),
  stripe_payment_intent_id TEXT,
  terms_digest TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  settled_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CHECK (wallet_funded_coins + stripe_funded_coins = amount_coins)
);

CREATE UNIQUE INDEX IF NOT EXISTS hussh_coin_escrows_active_request_idx
  ON public.hussh_coin_escrows (request_id)
  WHERE status = 'held';

CREATE INDEX IF NOT EXISTS hussh_coin_escrows_requester_idx
  ON public.hussh_coin_escrows (requester_user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS hussh_coin_escrows_owner_idx
  ON public.hussh_coin_escrows (owner_user_id, created_at DESC);

ALTER TABLE public.hussh_coin_escrows ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF to_regprocedure('public.install_account_deletion_write_guards()') IS NOT NULL THEN
    PERFORM public.install_account_deletion_write_guards();
  END IF;
END $$;
