-- Optional execution surface attribution; historical observations stay unknown.
ALTER TABLE public.one_product_activity_observations
  ADD COLUMN IF NOT EXISTS surface TEXT NULL
  CHECK (surface IN ('chat', 'voice', 'direct_ui'));
