-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- Safe rollback for 475_open_ended_negotiation_escrow_and_push.sql.

BEGIN;

DROP TABLE IF EXISTS public.hussh_coin_escrows;

ALTER TABLE public.pkm_answer_requests
  DROP CONSTRAINT IF EXISTS pkm_answer_requests_negotiation_state_check,
  DROP CONSTRAINT IF EXISTS pkm_answer_requests_negotiation_round_check,
  DROP CONSTRAINT IF EXISTS pkm_answer_requests_negotiation_history_check,
  DROP CONSTRAINT IF EXISTS pkm_answer_requests_agreed_amount_cents_check;

ALTER TABLE public.pkm_answer_requests
  DROP COLUMN IF EXISTS negotiation_state,
  DROP COLUMN IF EXISTS negotiation_round,
  DROP COLUMN IF EXISTS negotiation_history,
  DROP COLUMN IF EXISTS agreed_amount_cents,
  DROP COLUMN IF EXISTS escrow_id,
  DROP COLUMN IF EXISTS owner_steering_prompt,
  DROP COLUMN IF EXISTS linked_browser_task_id,
  DROP COLUMN IF EXISTS not_found_reason;

ALTER TABLE public.pkm_answer_requests
  DROP CONSTRAINT IF EXISTS pkm_answer_requests_status_check;
ALTER TABLE public.pkm_answer_requests
  ADD CONSTRAINT pkm_answer_requests_status_check CHECK (status IN (
    'awaiting_owner_engagement', 'pending_resolution', 'awaiting_owner',
    'approved', 'declined', 'answering', 'answered', 'expired', 'cancelled'
  )) NOT VALID;

ALTER TABLE public.pkm_answer_requests
  DROP CONSTRAINT IF EXISTS pkm_answer_requests_offered_amount_cents_check;
ALTER TABLE public.pkm_answer_requests
  ADD CONSTRAINT pkm_answer_requests_offered_amount_cents_check CHECK (
    offered_amount_cents IS NULL
    OR (offered_amount_cents >= 0 AND offered_amount_cents <= 1000000)
  ) NOT VALID;

ALTER TABLE public.pkm_answer_deliveries
  DROP CONSTRAINT IF EXISTS pkm_answer_deliveries_source_kind_check;
ALTER TABLE public.pkm_answer_deliveries
  ADD CONSTRAINT pkm_answer_deliveries_source_kind_check CHECK (
    source_kind IN ('pkm_answer', 'vault_blob')
  ) NOT VALID;

COMMIT;
