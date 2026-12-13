-- Optional execution surface attribution; historical observations stay unknown.
-- Uses lock_timeout + NOT VALID + VALIDATE CONSTRAINT so concurrent writes are
-- never blocked by a full table scan under ACCESS EXCLUSIVE.
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.one_product_activity_observations
  ADD COLUMN IF NOT EXISTS surface TEXT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'one_product_activity_observations_surface_check'
      AND conrelid = 'public.one_product_activity_observations'::regclass
  ) THEN
    ALTER TABLE public.one_product_activity_observations
      ADD CONSTRAINT one_product_activity_observations_surface_check
      CHECK (surface IN ('chat', 'voice', 'direct_ui')) NOT VALID;
  END IF;
END
$$;

ALTER TABLE public.one_product_activity_observations
  VALIDATE CONSTRAINT one_product_activity_observations_surface_check;
