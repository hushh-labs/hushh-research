DROP TRIGGER IF EXISTS trg_z_clear_stale_gmail_mailbox_portrait ON public.kai_gmail_connections;
DROP FUNCTION IF EXISTS public.clear_stale_gmail_mailbox_portrait();
ALTER TABLE public.kai_gmail_connections
  DROP COLUMN IF EXISTS mailbox_portrait,
  DROP COLUMN IF EXISTS mailbox_portrait_refresh_after;
