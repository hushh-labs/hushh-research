-- The Shared Mail grant already authorizes the mailbox owner's Google profile.
-- This optional presentation cache lives and expires with the connection.
ALTER TABLE public.kai_gmail_connections
  ADD COLUMN IF NOT EXISTS mailbox_portrait jsonb,
  ADD COLUMN IF NOT EXISTS mailbox_portrait_refresh_after timestamptz;

CREATE OR REPLACE FUNCTION public.clear_stale_gmail_mailbox_portrait()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.followup_read_generation IS DISTINCT FROM OLD.followup_read_generation
     OR NEW.google_email IS DISTINCT FROM OLD.google_email
     OR NEW.google_sub IS DISTINCT FROM OLD.google_sub
     OR NEW.status IS DISTINCT FROM 'connected'
     OR NEW.revoked IS DISTINCT FROM FALSE THEN
    NEW.mailbox_portrait := NULL;
    NEW.mailbox_portrait_refresh_after := NULL;
  END IF;
  RETURN NEW;
END $$;

-- Run after the existing BEFORE trigger that rotates the Gmail grant generation.
DROP TRIGGER IF EXISTS trg_z_clear_stale_gmail_mailbox_portrait ON public.kai_gmail_connections;
CREATE TRIGGER trg_z_clear_stale_gmail_mailbox_portrait
  BEFORE UPDATE ON public.kai_gmail_connections
  FOR EACH ROW EXECUTE FUNCTION public.clear_stale_gmail_mailbox_portrait();
