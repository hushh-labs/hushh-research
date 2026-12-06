-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- Post-release revocation and server-side ciphertext disposal for open-ended
-- answer requests (`pkm_answer_requests` + `pkm_answer_deliveries` deletion).
-- Additive, idempotent, replay-safe expansion on top of 475.

ALTER TABLE public.pkm_answer_requests
  ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS disposed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS revocation_reason TEXT;

DO $$
DECLARE
  con_name TEXT;
BEGIN
  -- Extend status CHECK constraint to include 'revoked' without narrowing on replay.
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    WHERE c.conrelid = 'public.pkm_answer_requests'::regclass
      AND c.contype = 'c'
      AND c.conname = 'pkm_answer_requests_status_check'
      AND pg_get_constraintdef(c.oid) LIKE '%revoked%'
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
        'revoked', 'expired', 'cancelled'
      ));
  END IF;

  -- Allow revoked rows to retain their historical answered_at audit timestamp
  -- (or remain NULL when revoked while still approved/answering).
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    WHERE c.conrelid = 'public.pkm_answer_requests'::regclass
      AND c.contype = 'c'
      AND c.conname = 'pkm_answer_requests_answered_at'
      AND pg_get_constraintdef(c.oid) LIKE '%revoked%'
  ) THEN
    ALTER TABLE public.pkm_answer_requests
      DROP CONSTRAINT IF EXISTS pkm_answer_requests_answered_at;

    ALTER TABLE public.pkm_answer_requests
      ADD CONSTRAINT pkm_answer_requests_answered_at CHECK (
        (status = 'answered' AND answered_at IS NOT NULL)
        OR status = 'revoked'
        OR (status NOT IN ('answered', 'revoked') AND answered_at IS NULL)
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    WHERE c.conrelid = 'public.pkm_answer_requests'::regclass
      AND c.contype = 'c'
      AND c.conname = 'pkm_answer_requests_revoked_at'
  ) THEN
    ALTER TABLE public.pkm_answer_requests
      ADD CONSTRAINT pkm_answer_requests_revoked_at CHECK (
        (status = 'revoked') = (revoked_at IS NOT NULL)
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_pkm_answer_requests_owner_revoked
  ON public.pkm_answer_requests (owner_user_id, revoked_at DESC)
  WHERE revoked_at IS NOT NULL;
