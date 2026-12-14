-- Roll back optional execution surface attribution; existing observation capture stays valid.
ALTER TABLE public.one_product_activity_observations
  DROP COLUMN IF EXISTS surface;
