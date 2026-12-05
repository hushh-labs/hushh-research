-- Open-ended advisor-to-client statement fulfillment and encrypted Vault Blob release.
-- Additive, replay-safe expansion on pkm_answer_requests and pkm_answer_deliveries.
-- Preserves all existing paid-answer rows, constraints, and Drive delivery contracts.

ALTER TABLE pkm_answer_requests
  ADD COLUMN IF NOT EXISTS engagement_mode TEXT NOT NULL DEFAULT 'immediate',
  ADD COLUMN IF NOT EXISTS format_preference TEXT NOT NULL DEFAULT 'either',
  ADD COLUMN IF NOT EXISTS offered_amount_cents INTEGER,
  ADD COLUMN IF NOT EXISTS vault_blob_ref JSONB,
  ADD COLUMN IF NOT EXISTS remind_monthly BOOLEAN NOT NULL DEFAULT FALSE;

DO $$
DECLARE
  con_name TEXT;
BEGIN
  -- Extend status CHECK constraint to include awaiting_owner_engagement (0-token arrival).
  -- Skip when an equal or broader named constraint is already installed (e.g. migration 475
  -- adding 'not_found') so sequential replay never narrows live rows.
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    WHERE c.conrelid = 'public.pkm_answer_requests'::regclass
      AND c.contype = 'c'
      AND c.conname = 'pkm_answer_requests_status_check'
      AND pg_get_constraintdef(c.oid) LIKE '%awaiting_owner_engagement%'
  ) THEN
    FOR con_name IN
      SELECT c.conname
      FROM pg_constraint c
      WHERE c.conrelid = 'public.pkm_answer_requests'::regclass
        AND c.contype = 'c'
        AND pg_get_constraintdef(c.oid) LIKE '%pending_resolution%'
        AND pg_get_constraintdef(c.oid) LIKE '%awaiting_owner%'
    LOOP
      EXECUTE format('ALTER TABLE public.pkm_answer_requests DROP CONSTRAINT %I', con_name);
    END LOOP;

    ALTER TABLE public.pkm_answer_requests
      DROP CONSTRAINT IF EXISTS pkm_answer_requests_status_check;

    ALTER TABLE public.pkm_answer_requests
      ADD CONSTRAINT pkm_answer_requests_status_check CHECK (status IN (
        'awaiting_owner_engagement', 'pending_resolution', 'awaiting_owner',
        'approved', 'declined', 'answering', 'answered', 'expired', 'cancelled'
      ));
  END IF;

  -- Allow explicit $0 free owner Vault Blob release alongside existing whole-dollar paid range.
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    WHERE c.conrelid = 'public.pkm_answer_requests'::regclass
      AND c.contype = 'c'
      AND c.conname = 'pkm_answer_requests_amount_cents_check'
      AND pg_get_constraintdef(c.oid) LIKE '%amount_cents = 0%'
  ) THEN
    FOR con_name IN
      SELECT c.conname
      FROM pg_constraint c
      WHERE c.conrelid = 'public.pkm_answer_requests'::regclass
        AND c.contype = 'c'
        AND pg_get_constraintdef(c.oid) LIKE '%amount_cents%'
        AND pg_get_constraintdef(c.oid) LIKE '%50000%'
    LOOP
      EXECUTE format('ALTER TABLE public.pkm_answer_requests DROP CONSTRAINT %I', con_name);
    END LOOP;

    ALTER TABLE public.pkm_answer_requests
      DROP CONSTRAINT IF EXISTS pkm_answer_requests_amount_cents_check;

    ALTER TABLE public.pkm_answer_requests
      ADD CONSTRAINT pkm_answer_requests_amount_cents_check CHECK (
        amount_cents IS NULL
        OR amount_cents = 0
        OR (amount_cents BETWEEN 100 AND 50000 AND amount_cents % 100 = 0)
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.pkm_answer_requests'::regclass
      AND conname = 'pkm_answer_requests_engagement_mode_check'
  ) THEN
    ALTER TABLE public.pkm_answer_requests
      ADD CONSTRAINT pkm_answer_requests_engagement_mode_check
      CHECK (engagement_mode IN ('immediate', 'owner_deferred'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.pkm_answer_requests'::regclass
      AND conname = 'pkm_answer_requests_format_preference_check'
  ) THEN
    ALTER TABLE public.pkm_answer_requests
      ADD CONSTRAINT pkm_answer_requests_format_preference_check
      CHECK (format_preference IN ('pdf', 'structured', 'either'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.pkm_answer_requests'::regclass
      AND conname = 'pkm_answer_requests_offered_amount_cents_check'
  ) THEN
    ALTER TABLE public.pkm_answer_requests
      ADD CONSTRAINT pkm_answer_requests_offered_amount_cents_check
      CHECK (
        offered_amount_cents IS NULL
        OR (offered_amount_cents >= 0 AND offered_amount_cents <= 1000000)
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.pkm_answer_requests'::regclass
      AND conname = 'pkm_answer_requests_vault_blob_ref_check'
  ) THEN
    ALTER TABLE public.pkm_answer_requests
      ADD CONSTRAINT pkm_answer_requests_vault_blob_ref_check
      CHECK (vault_blob_ref IS NULL OR jsonb_typeof(vault_blob_ref) = 'object');
  END IF;
END $$;

ALTER TABLE pkm_answer_deliveries
  ADD COLUMN IF NOT EXISTS source_kind TEXT NOT NULL DEFAULT 'pkm_answer',
  ADD COLUMN IF NOT EXISTS vault_blob_ref JSONB;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.pkm_answer_deliveries'::regclass
      AND conname = 'pkm_answer_deliveries_source_kind_check'
  ) THEN
    ALTER TABLE public.pkm_answer_deliveries
      ADD CONSTRAINT pkm_answer_deliveries_source_kind_check
      CHECK (source_kind IN ('pkm_answer', 'vault_blob'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.pkm_answer_deliveries'::regclass
      AND conname = 'pkm_answer_deliveries_vault_blob_ref_check'
  ) THEN
    ALTER TABLE public.pkm_answer_deliveries
      ADD CONSTRAINT pkm_answer_deliveries_vault_blob_ref_check
      CHECK (vault_blob_ref IS NULL OR jsonb_typeof(vault_blob_ref) = 'object');
  END IF;
END $$;
