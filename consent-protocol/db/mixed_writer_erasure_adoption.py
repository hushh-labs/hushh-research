"""Catalog proof shared by immutable 420 replay and the read-only dark observer."""

QUALIFIED_ERASURE = """
SELECT EXISTS (
 SELECT FROM pg_catalog.pg_trigger t
 JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid
 JOIN pg_catalog.pg_language l ON l.oid=p.prolang
 JOIN pg_catalog.pg_class budgets ON budgets.oid=to_regclass('public.connection_request_budgets')
 JOIN pg_catalog.pg_class grants ON grants.oid=to_regclass('public.information_subscriptions')
 WHERE t.tgrelid='public.account_deletion_tombstones'::regclass
 AND t.tgname='erase_mixed_writer_owner_rows' AND t.tgenabled='O'
 AND NOT t.tgisinternal AND t.tgtype=17 AND t.tgqual IS NULL
 AND t.tgattr=''::int2vector AND t.tgnargs=0 AND t.tgargs=''::bytea
 AND t.tgparentid=0 AND t.tgconstraint=0 AND NOT t.tgdeferrable AND NOT t.tginitdeferred
 AND t.tgoldtable IS NULL AND t.tgnewtable IS NULL
 AND p.oid=to_regprocedure('public.erase_mixed_writer_owner_rows()')
 AND p.prosecdef AND NOT p.proleakproof AND l.lanname='plpgsql' AND p.provolatile='v'
 AND p.prorettype='pg_catalog.trigger'::regtype AND p.pronargs=0
 AND p.proconfig=ARRAY['search_path=pg_catalog, pg_temp','row_security=off']
 AND p.proowner=budgets.relowner AND p.proowner=grants.relowner
 AND budgets.relkind='r' AND grants.relkind='r'
 AND grants.relrowsecurity AND NOT grants.relforcerowsecurity AND NOT budgets.relforcerowsecurity
 AND NOT EXISTS (
    SELECT FROM aclexplode(coalesce(p.proacl, acldefault('f',p.proowner))) a
    WHERE a.grantee<>p.proowner
 )
 AND EXISTS (
    SELECT FROM pg_catalog.pg_trigger g WHERE g.tgrelid=t.tgrelid
    AND g.tgname='account_provider_cleanup_phase' AND g.tgenabled='O'
    AND g.tgfoid=to_regprocedure('public.guard_account_provider_cleanup_phase()')
    AND g.tgtype=31 AND NOT g.tgisinternal AND g.tgqual IS NULL
 )
 AND NOT EXISTS (SELECT FROM pg_trigger other WHERE other.tgfoid=p.oid AND other.oid<>t.oid)
 AND encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')=
 '3eb70eba470eff0d98736aa912674e528229ab141a90c1aca1300623916e6810'
)
"""


def mixed_writer_qualification_sql() -> str:
    """Fresh pre-508 installations have neither object. Refuse partial or altered successors."""
    return f"""DO $mixed_writer_guard$
BEGIN
 LOCK TABLE public.account_deletion_tombstones IN SHARE UPDATE EXCLUSIVE MODE;
 IF to_regprocedure('public.erase_mixed_writer_owner_rows()') IS NULL
 AND NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid='public.account_deletion_tombstones'::regclass
                 AND tgname='erase_mixed_writer_owner_rows') THEN RETURN; END IF;
 IF NOT ({QUALIFIED_ERASURE}) THEN
   RAISE EXCEPTION 'Unqualified mixed-writer erasure successor';
 END IF;
END
$mixed_writer_guard$;
"""
