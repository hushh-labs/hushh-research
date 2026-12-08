"""Qualify migration 482's exact ledger trigger during immutable 420 replay."""

from __future__ import annotations

import hashlib
import re
from pathlib import Path

SOURCE = "482_one_referral_domain_completions.sql"
SOURCE_SHA256 = "3b6e97a5b98f957b0dabbdd63dd9847fb0c6d3bfc44c36493eea52904ff27383"
FUNCTION_SHA256 = "823ad1bd264a65916136937529c8eb6da529d554efd51178c2f655104c4711ac"
TRIGGER = "one_referral_location_completion"
TRIGGER_DEFINITION = (
    "CREATE CONSTRAINT TRIGGER one_referral_location_completion AFTER UPDATE ON "
    "public.one_action_directive_ledger DEFERRABLE INITIALLY DEFERRED FOR EACH ROW "
    "WHEN (((new.state = 'settled'::text) AND (new.settlement_status = 'succeeded'::text) "
    "AND ((old.state IS DISTINCT FROM 'settled'::text) OR "
    "(old.settlement_status IS DISTINCT FROM 'succeeded'::text)))) EXECUTE FUNCTION "
)


def _literal(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def qualification_sql() -> str:
    """An allowed name alone never admits changed code, ownership or firing rules."""
    definitions = ",".join(
        _literal(TRIGGER_DEFINITION + name + "()") for name in (TRIGGER, "public." + TRIGGER)
    )
    return f"""DO $qualify_referral_completion$
DECLARE installed record; routine record; ledger_owner oid;
BEGIN
 LOCK TABLE public.one_action_directive_ledger IN ACCESS EXCLUSIVE MODE;
 IF to_regprocedure('public.{TRIGGER}()') IS NULL AND NOT EXISTS(
   SELECT 1 FROM pg_trigger WHERE tgrelid='public.one_action_directive_ledger'::regclass
     AND tgname='{TRIGGER}') THEN RETURN; END IF;
 SELECT t.*,k.convalidated,k.conrelid,k.contype,pg_get_triggerdef(t.oid,false) AS definition
   INTO installed FROM pg_trigger t LEFT JOIN pg_constraint k ON k.oid=t.tgconstraint
   WHERE t.tgrelid='public.one_action_directive_ledger'::regclass AND t.tgname='{TRIGGER}';
 IF NOT FOUND THEN RAISE EXCEPTION 'Unqualified referral completion successor'; END IF;
 SELECT * INTO routine FROM pg_proc WHERE oid=to_regprocedure('public.{TRIGGER}()');
 IF NOT FOUND THEN RAISE EXCEPTION 'Unqualified referral completion successor'; END IF;
 SELECT relowner INTO ledger_owner FROM pg_class
   WHERE oid='public.one_action_directive_ledger'::regclass;
 IF installed.tgfoid<>routine.oid OR installed.tgtype<>17 OR installed.tgenabled<>'O'
   OR installed.tgisinternal OR NOT installed.tgdeferrable OR NOT installed.tginitdeferred
   OR installed.tgparentid<>0 OR installed.tgnargs<>0 OR installed.tgargs<>''::bytea
   OR installed.tgattr::text<>'' OR installed.contype IS DISTINCT FROM 't'
   OR installed.convalidated IS DISTINCT FROM true
   OR installed.conrelid IS DISTINCT FROM installed.tgrelid
   OR installed.definition NOT IN ({definitions})
   OR routine.proowner<>ledger_owner OR routine.prokind<>'f'
   OR routine.prorettype<>'pg_catalog.trigger'::regtype OR routine.pronargs<>0
   OR routine.proretset OR routine.proisstrict OR routine.prosecdef OR routine.proleakproof
   OR routine.provolatile<>'v' OR routine.proparallel<>'u' OR routine.proconfig IS NOT NULL
   OR routine.prosupport<>0 OR routine.provariadic<>0 OR routine.pronargdefaults<>0
   OR routine.prolang<>(SELECT oid FROM pg_language WHERE lanname='plpgsql')
   OR encode(sha256(convert_to(pg_get_functiondef(routine.oid),'UTF8')),'hex')<>'{FUNCTION_SHA256}'
   OR EXISTS(SELECT 1 FROM aclexplode(coalesce(routine.proacl,acldefault('f',routine.proowner))) a
     WHERE a.grantee<>routine.proowner OR a.grantor<>routine.proowner
       OR a.privilege_type<>'EXECUTE' OR a.is_grantable) THEN
   RAISE EXCEPTION 'Unqualified referral completion successor';
 END IF;
END $qualify_referral_completion$;
"""


def qualify_foundation_sql(sql: str) -> str:
    """Extend only the checked constraint inventory; keep published 420 untouched."""
    from db.migration_authority import MigrationAuthorityError

    source = (Path(__file__).parent / "migrations" / SOURCE).read_text(encoding="utf-8")
    if hashlib.sha256(source.encode("utf-8")).hexdigest() != SOURCE_SHA256:
        raise MigrationAuthorityError("Referral completion migration source changed")
    lines = [
        line
        for line in sql.splitlines()
        if line.startswith(" IF EXISTS(SELECT 1 FROM pg_constraint k JOIN pg_class c")
        and line.endswith(
            "THEN RAISE EXCEPTION 'Unqualified private-agent constraint drift'; END IF;"
        )
    ]
    anchor = ") expected(t,name,definition,validated)"
    if (
        len(lines) != 1
        or lines[0].count(anchor) != 1
        or len(re.findall(r"^BEGIN;[ \t]*$", sql, flags=re.M)) != 1
    ):
        raise MigrationAuthorityError("Private-agent referral constraint inventory changed")
    entry = (
        ",('one_action_directive_ledger','one_referral_location_completion',"
        "'TRIGGER DEFERRABLE INITIALLY DEFERRED',true)"
    )
    sql = sql.replace(lines[0], lines[0].replace(anchor, entry + anchor), 1)
    return sql.replace("BEGIN;", "BEGIN;\n" + qualification_sql(), 1)
