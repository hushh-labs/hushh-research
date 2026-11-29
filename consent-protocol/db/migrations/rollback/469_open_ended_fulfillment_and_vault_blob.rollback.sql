-- Safe rollback for 469_open_ended_fulfillment_and_vault_blob.sql.
-- Refuses schema downgrade while any awaiting_owner_engagement, $0 release,
-- or vault_blob delivery record remains in the database.

BEGIN;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.pkm_answer_requests
    WHERE status = 'awaiting_owner_engagement'
       OR amount_cents = 0
       OR engagement_mode = 'owner_deferred'
       OR vault_blob_ref IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Open-ended fulfillment rows prevent schema rollback';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.pkm_answer_deliveries
    WHERE source_kind = 'vault_blob' OR vault_blob_ref IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Vault blob delivery rows prevent schema rollback';
  END IF;
END $$;

ALTER TABLE public.pkm_answer_deliveries
  DROP CONSTRAINT IF EXISTS pkm_answer_deliveries_vault_blob_ref_check,
  DROP CONSTRAINT IF EXISTS pkm_answer_deliveries_source_kind_check,
  DROP COLUMN IF EXISTS vault_blob_ref,
  DROP COLUMN IF EXISTS source_kind;

ALTER TABLE public.pkm_answer_requests
  DROP CONSTRAINT IF EXISTS pkm_answer_requests_vault_blob_ref_check,
  DROP CONSTRAINT IF EXISTS pkm_answer_requests_offered_amount_cents_check,
  DROP CONSTRAINT IF EXISTS pkm_answer_requests_format_preference_check,
  DROP CONSTRAINT IF EXISTS pkm_answer_requests_engagement_mode_check,
  DROP CONSTRAINT IF EXISTS pkm_answer_requests_amount_cents_check,
  DROP CONSTRAINT IF EXISTS pkm_answer_requests_status_check,
  DROP COLUMN IF EXISTS remind_monthly,
  DROP COLUMN IF EXISTS vault_blob_ref,
  DROP COLUMN IF EXISTS offered_amount_cents,
  DROP COLUMN IF EXISTS format_preference,
  DROP COLUMN IF EXISTS engagement_mode;

ALTER TABLE public.pkm_answer_requests
  ADD CONSTRAINT pkm_answer_requests_status_check CHECK (status IN (
    'pending_resolution', 'awaiting_owner', 'approved', 'declined',
    'answering', 'answered', 'expired', 'cancelled'
  )),
  ADD CONSTRAINT pkm_answer_requests_amount_cents_check CHECK (
    amount_cents IS NULL
    OR (amount_cents BETWEEN 100 AND 50000 AND amount_cents % 100 = 0)
  );

COMMIT;
