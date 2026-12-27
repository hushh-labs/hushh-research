-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- Both old and new writers enter the same qualified, atomic 418 transition.
-- This hook never creates authority or advances the provider journal.
DO $preconditions$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_catalog.pg_class b, pg_catalog.pg_class s
    WHERE b.oid = 'public.connection_request_budgets'::regclass
      AND s.oid = 'public.information_subscriptions'::regclass
      AND b.relkind = 'r' AND s.relkind = 'r'
      AND b.relowner = CURRENT_USER::regrole AND s.relowner = b.relowner
      AND s.relrowsecurity AND NOT s.relforcerowsecurity AND NOT b.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION '508 requires the shared budget and subscription table owner and compatible RLS';
  END IF;
  IF NOT EXISTS (
    SELECT FROM pg_catalog.pg_trigger
    WHERE tgrelid = 'public.account_deletion_tombstones'::regclass
      AND tgname = 'account_provider_cleanup_phase' AND tgenabled = 'O'
      AND tgfoid = 'public.guard_account_provider_cleanup_phase()'::regprocedure
      AND tgtype = 31 AND NOT tgisinternal AND tgqual IS NULL
  ) THEN
    RAISE EXCEPTION '508 requires the qualified provider cleanup phase guard';
  END IF;
END
$preconditions$;

CREATE OR REPLACE FUNCTION public.erase_mixed_writer_owner_rows()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET row_security = off
AS $erase$
BEGIN
  IF TG_RELID <> 'public.account_deletion_tombstones'::regclass
     OR TG_NAME <> 'erase_mixed_writer_owner_rows' OR TG_OP <> 'UPDATE'
     OR TG_WHEN <> 'AFTER' OR TG_LEVEL <> 'ROW' OR TG_NARGS <> 0 THEN
    RAISE EXCEPTION 'invalid mixed-writer erasure binding' USING ERRCODE = '42501';
  END IF;
  IF NEW.cleanup_intent_kind IS DISTINCT FROM 'full_account'
     OR OLD.erasure_phase IS DISTINCT FROM 'provider_cleanup'
     OR NEW.erasure_phase IS DISTINCT FROM 'local_erasure' THEN
    RETURN NEW;
  END IF;
  IF OLD.cleanup_intent_kind IS DISTINCT FROM NEW.cleanup_intent_kind
     OR NEW.account_owner_id IS NULL OR btrim(NEW.account_owner_id) = ''
     OR OLD.account_owner_id IS DISTINCT FROM NEW.account_owner_id
     OR OLD.user_id_hash IS DISTINCT FROM NEW.user_id_hash
     OR NEW.user_id_hash IS DISTINCT FROM
        'sha256:' || encode(sha256(convert_to(NEW.account_owner_id, 'UTF8')), 'hex')
     OR OLD.provider_cleanup_id IS DISTINCT FROM NEW.provider_cleanup_id
     OR public.account_provider_cleanup_qualified(
          NEW.provider_cleanup_receipt, NEW.provider_cleanup_inventory,
          NEW.user_id_hash, NEW.provider_cleanup_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'unqualified mixed-writer erasure' USING ERRCODE = '42501';
  END IF;

  DELETE FROM public.connection_request_budgets WHERE user_id = NEW.account_owner_id;
  DELETE FROM public.information_subscriptions
    WHERE owner_user_id = NEW.account_owner_id OR subscriber_id = NEW.account_owner_id;
  RETURN NEW;
END
$erase$;

REVOKE ALL ON FUNCTION public.erase_mixed_writer_owner_rows() FROM PUBLIC;

-- Refuse inherited non-owner EXECUTE grants, including altered default privileges.
DO $acl$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_catalog.pg_proc p
    WHERE p.oid = 'public.erase_mixed_writer_owner_rows()'::regprocedure
      AND p.proowner = CURRENT_USER::regrole
      AND NOT EXISTS (
        SELECT FROM pg_catalog.aclexplode(coalesce(p.proacl, acldefault('f',p.proowner))) a
        WHERE a.grantee <> p.proowner
      )
  ) THEN
    RAISE EXCEPTION '508 requires owner-only function execution';
  END IF;
END
$acl$;

CREATE OR REPLACE TRIGGER erase_mixed_writer_owner_rows
  AFTER UPDATE ON public.account_deletion_tombstones
  FOR EACH ROW EXECUTE FUNCTION public.erase_mixed_writer_owner_rows();
