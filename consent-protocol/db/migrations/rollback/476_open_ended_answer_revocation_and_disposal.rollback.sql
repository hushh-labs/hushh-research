-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- Safe rollback for 476_open_ended_answer_revocation_and_disposal.sql.

DROP INDEX IF EXISTS public.idx_pkm_answer_requests_owner_revoked;

ALTER TABLE public.pkm_answer_requests
  DROP CONSTRAINT IF EXISTS pkm_answer_requests_revoked_at,
  DROP CONSTRAINT IF EXISTS pkm_answer_requests_answered_at;

ALTER TABLE public.pkm_answer_requests
  ADD CONSTRAINT pkm_answer_requests_answered_at CHECK (
    (status = 'answered') = (answered_at IS NOT NULL)
  ) NOT VALID;

ALTER TABLE public.pkm_answer_requests
  DROP COLUMN IF EXISTS revoked_at,
  DROP COLUMN IF EXISTS disposed_at,
  DROP COLUMN IF EXISTS revocation_reason;

ALTER TABLE public.pkm_answer_requests
  DROP CONSTRAINT IF EXISTS pkm_answer_requests_status_check;
ALTER TABLE public.pkm_answer_requests
  ADD CONSTRAINT pkm_answer_requests_status_check CHECK (status IN (
    'awaiting_owner_engagement', 'pending_resolution', 'awaiting_owner',
    'approved', 'declined', 'answering', 'answered', 'not_found',
    'expired', 'cancelled'
  )) NOT VALID;
