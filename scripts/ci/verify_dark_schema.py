"""Read-only PostgreSQL 15 evidence for the recorded dark release.

The caller authenticates the production instance and owns the connection and
repeatable-read transaction. No connection setup, migration, or release authority.
Keep the independent deletion boundary and cleanup delivery checks in place.
"""

from __future__ import annotations

from typing import Any

_SCOPE = """
SELECT pg_catalog.current_database() = 'hushh_vault'
   AND pg_catalog.current_setting('server_version_num')::integer / 10000 = 15
   AND pg_catalog.current_setting('transaction_read_only') = 'on'
   AND pg_catalog.current_setting('transaction_isolation') IN ('repeatable read','serializable')
   AND (pg_catalog.current_schemas(true))[1] = 'pg_catalog'
   AND pg_catalog.has_schema_privilege('public','USAGE')
"""

# Use the same public, visible, non-RLS ledger identity as observe_ledger_rows.
# This observation additionally requires that it exists, is permanent and empty.
_LEDGER = """
SELECT c.relkind='r' AND c.relpersistence='p' AND NOT c.relrowsecurity
   AND c.oid=to_regclass('schema_migrations') AND has_table_privilege(c.oid,'SELECT')
   AND (SELECT array_agg(attname::text ORDER BY attname) FROM pg_catalog.pg_attribute
        WHERE attrelid=c.oid AND attnum>0 AND NOT attisdropped) = ARRAY[
         'applied_at','backup_checksum_sha256','baseline_through','catalog_sha256',
         'checksum_sha256','created_at','database_identity_hash','deploy_sha','duration_ms',
         'failure_class','filename','migration_id','preservation_manifest_id','status','updated_at']
FROM pg_catalog.pg_class c WHERE c.oid=to_regclass('public.schema_migrations')
"""

# Compare PostgreSQL's non-pretty deparser output, including boolean grouping.
# In particular a mere mention of 24 or the absence of 720 proves nothing.
_CHECKS = {
    (
        "system_push_outbox",
        "system_push_outbox_source_kind_check",
    ): "CHECK ((source_kind = ANY (ARRAY['share'::text, 'location_request'::text, "
    "'circle_member'::text, 'connection_request'::text, 'calendar_email_followup'::text, "
    "'answer_request'::text, 'scheduled_run'::text])))",
    (
        "actor_profiles",
        "actor_profiles_stripe_identity_state_check",
    ): "CHECK ((((stripe_identity_session_id IS NULL) AND (stripe_identity_mode IS NULL) "
    "AND (stripe_identity_status IS NULL) AND (stripe_identity_error_code IS NULL) "
    "AND (stripe_identity_verified_at IS NULL)) OR ((stripe_identity_session_id IS NOT NULL) "
    "AND (stripe_identity_session_id ~ '^vs_[A-Za-z0-9]+$'::text) "
    "AND (stripe_identity_mode IS NOT NULL) AND (stripe_identity_mode = ANY (ARRAY['test'::text, 'live'::text])) "
    "AND (stripe_identity_status IS NOT NULL) AND (stripe_identity_status = ANY "
    "(ARRAY['requires_input'::text, 'processing'::text, 'verified'::text, 'canceled'::text])) "
    "AND ((stripe_identity_status = 'verified'::text) = (stripe_identity_verified_at IS NOT NULL)) "
    "AND ((stripe_identity_error_code IS NULL) OR (stripe_identity_status = 'requires_input'::text)))))",
    (
        "one_product_activity_observations",
        "one_product_activity_observations_surface_check",
    ): "CHECK ((surface = ANY (ARRAY['chat'::text, 'voice'::text, 'direct_ui'::text])))",
    (
        "calendar_booking_records",
        "calendar_booking_records_kind_check",
    ): "CHECK ((kind = ANY (ARRAY['schedule'::text, 'link'::text, 'reservation'::text, 'review'::text])))",
    (
        "one_location_share_grants",
        "one_location_share_grants_duration_contract",
    ): "CHECK ((((duration_mode = 'timed'::text) AND (duration_hours IS NOT NULL) "
    "AND (duration_hours > (0)::numeric) AND (duration_hours <= (24)::numeric) "
    "AND (expires_at IS NOT NULL)) OR ((duration_mode = 'until_stopped'::text) "
    "AND (duration_hours IS NULL) AND (expires_at IS NULL))))",
}
for _column in ("pinned_at", "archived_at", "created_at", "updated_at"):
    _table = "direct_message_conversation_preferences"
    _CHECKS[_table, f"{_table}_{_column}_check"] = (
        f"CHECK ((({_column} IS NULL) OR isfinite({_column})))"
        if _column in ("pinned_at", "archived_at")
        else f"CHECK (isfinite({_column}))"
    )

_CONSTRAINTS = """
SELECT r.relname, c.conname, c.convalidated, pg_get_constraintdef(c.oid,false)
FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_class r ON r.oid=c.conrelid
WHERE r.relnamespace='public'::regnamespace AND r.relkind='r' AND r.relpersistence='p'
  AND c.contype='c' AND c.conname=ANY($1::text[])
LIMIT cardinality($1::text[])+1
"""

_COLUMNS = """
SELECT NOT EXISTS (
 SELECT FROM (VALUES
 ('actor_profiles','stripe_identity_session_id','text',false),
 ('actor_profiles','stripe_identity_mode','text',false),
 ('actor_profiles','stripe_identity_status','text',false),
 ('actor_profiles','stripe_identity_error_code','text',false),
 ('actor_profiles','stripe_identity_verified_at','timestamptz',false),
 ('one_product_activity_observations','surface','text',false),
 ('calendar_booking_records','user_id','text',true),
 ('calendar_booking_records','kind','text',true),
 ('calendar_booking_records','record_id','text',true),
 ('calendar_booking_records','sealed','text',true),
 ('calendar_booking_records','retire_at','timestamptz',false),
 ('direct_message_conversation_preferences','user_id','text',true),
 ('direct_message_conversation_preferences','conversation_id','uuid',true),
 ('direct_message_conversation_preferences','muted','bool',true),
 ('direct_message_conversation_preferences','favorite','bool',true),
 ('direct_message_conversation_preferences','pinned_at','timestamptz',false),
 ('direct_message_conversation_preferences','archived_at','timestamptz',false),
 ('direct_message_conversation_preferences','created_at','timestamptz',true),
 ('direct_message_conversation_preferences','updated_at','timestamptz',true)
 ) e(rel,col,typ,required)
 WHERE NOT EXISTS (
  SELECT FROM pg_catalog.pg_attribute a
  WHERE a.attrelid=to_regclass('public.'||e.rel) AND a.attname=e.col
    AND a.atttypid=e.typ::regtype AND a.attnotnull=e.required AND NOT a.attisdropped
    AND (SELECT pg_get_expr(d.adbin,d.adrelid) FROM pg_catalog.pg_attrdef d
         WHERE d.adrelid=a.attrelid AND d.adnum=a.attnum)
        IS NOT DISTINCT FROM CASE WHEN e.col IN ('muted','favorite') THEN 'false'
                                 WHEN e.col IN ('created_at','updated_at') THEN 'clock_timestamp()' END))
"""

_KEYS = """
SELECT NOT EXISTS (
 SELECT FROM (VALUES
 ('calendar_booking_records','p','user_id,kind,record_id',NULL,NULL),
 ('calendar_booking_records','f','user_id','actor_profiles','user_id'),
 ('direct_message_conversation_preferences','p','user_id,conversation_id',NULL,NULL),
 ('direct_message_conversation_preferences','f','user_id','actor_profiles','user_id'),
 ('direct_message_conversation_preferences','f','conversation_id','conversations','id')
 ) e(rel,kind,cols,parent,refcol)
 WHERE NOT EXISTS (
  SELECT FROM pg_catalog.pg_constraint c
  WHERE c.conrelid=to_regclass('public.'||e.rel) AND c.contype=e.kind::"char" AND c.convalidated
    AND ARRAY(SELECT attname::text FROM unnest(c.conkey) WITH ORDINALITY k(num,pos)
              JOIN pg_catalog.pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.num
              ORDER BY k.pos)=string_to_array(e.cols,',')
    AND (e.kind='p' OR (c.confrelid=to_regclass('public.'||e.parent) AND c.confdeltype='c'
        AND c.confkey=ARRAY(SELECT attnum FROM pg_catalog.pg_attribute
                            WHERE attrelid=c.confrelid AND attname=e.refcol)))))
"""

_INDEXES = """
SELECT NOT EXISTS (
 SELECT FROM (VALUES
 ('actor_profiles','actor_profiles_stripe_identity_session_idx',true,
  'stripe_identity_mode,stripe_identity_session_id','(stripe_identity_session_id IS NOT NULL)'),
 ('calendar_booking_records','calendar_booking_retirement',false,'retire_at','(retire_at IS NOT NULL)'),
 ('direct_message_conversation_preferences','idx_direct_message_preferences_conversation',false,'conversation_id',NULL)
 ) e(rel,idx,uniq,cols,predicate)
 WHERE NOT EXISTS (
  SELECT FROM pg_catalog.pg_index i
  WHERE i.indrelid=to_regclass('public.'||e.rel) AND i.indexrelid=to_regclass('public.'||e.idx)
    AND i.indisvalid AND i.indisready AND i.indislive AND i.indisunique=e.uniq
    AND i.indexprs IS NULL AND pg_get_expr(i.indpred,i.indrelid) IS NOT DISTINCT FROM e.predicate
    AND ARRAY(SELECT pg_get_indexdef(i.indexrelid,n,false) FROM generate_series(1,i.indnatts) n)
        =string_to_array(e.cols,',')))
"""

# Match the reviewed PL/pgSQL bodies from migrations 423 and 494 without
# invoking a provider routine or reading account or conversation rows.
_PROVIDER = """
SELECT EXISTS (
 SELECT FROM pg_catalog.pg_proc p
 WHERE p.oid=to_regprocedure('public.account_provider_cleanup_contract_version()')
 AND p.prolang=(SELECT oid FROM pg_catalog.pg_language WHERE lanname='sql')
 AND p.prorettype='integer'::regtype AND NOT p.proretset AND p.provolatile='i'
 AND NOT p.prosecdef AND p.prosqlbody IS NULL AND btrim(p.prosrc)='SELECT 2')
"""

_TRIGGERS = """
WITH guarded(rel) AS (VALUES ('calendar_booking_records'),('direct_message_conversation_preferences')),
expected(rel,name,fn,kind,cols,argument,body) AS (
 SELECT rel,name,fn,kind,cols,'user_id',NULL::text FROM guarded CROSS JOIN (VALUES
 ('trg_reject_deleted_account_insert','reject_deleted_account_identity_write',7,''),
 ('trg_reject_deleted_account_reference_update','reject_deleted_account_identity_write',19,'1'),
 ('account_retired_generation_update','reject_retired_account_update',19,'')
 ) g(name,fn,kind,cols)
 UNION ALL VALUES
 ('account_deletion_tombstones','account_shared_provider_authority',
  'guard_account_shared_provider_authority',23,'',NULL,
  '0dc4ad60c4138b08cda46af243a1cbefa8a57bce2d0cf9c412196870f9f2a13b'),
 ('direct_message_conversation_preferences','trg_direct_message_preferences_participant',
  'guard_direct_message_preferences',23,'',NULL,
  '1a2566eae6b0b4493cca83c8a04265c8fe61fbbcbb11eb8d4528682fc8b7e788')
)
SELECT NOT EXISTS (
 SELECT FROM expected e WHERE NOT EXISTS (
  SELECT FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid
  WHERE t.tgrelid=to_regclass('public.'||e.rel) AND t.tgname=e.name
    AND t.tgfoid=to_regprocedure('public.'||e.fn||'()') AND t.tgenabled='O'
    AND NOT t.tgisinternal AND t.tgtype=e.kind AND t.tgattr::text=e.cols AND t.tgqual IS NULL
    AND t.tgargs=coalesce(convert_to(e.argument,'UTF8')||decode('00','hex'),''::bytea)
    AND (e.body IS NULL OR (p.prolang=(SELECT oid FROM pg_catalog.pg_language WHERE lanname='plpgsql')
         AND NOT p.prosecdef AND p.proconfig=ARRAY['search_path=pg_catalog, public']
         AND encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')=e.body))))
"""

_ACCESS = """
SELECT count(*)=2 AND bool_and(
 c.relkind='r' AND c.relpersistence='p' AND c.relowner=current_user::regrole
 AND (c.relname='calendar_booking_records' OR (c.relrowsecurity AND NOT c.relforcerowsecurity
      AND NOT EXISTS(SELECT FROM pg_catalog.pg_policy WHERE polrelid=c.oid)))
 AND NOT EXISTS(SELECT FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) WHERE grantee=0)
 AND NOT EXISTS(SELECT FROM pg_catalog.pg_attribute a CROSS JOIN LATERAL aclexplode(a.attacl) perm
                WHERE a.attrelid=c.oid AND perm.grantee=0 AND NOT a.attisdropped)
 AND NOT EXISTS(SELECT FROM pg_catalog.pg_roles r WHERE r.rolname IN ('anon','authenticated')
       AND (has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            OR has_any_column_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,REFERENCES'))))
AND NOT EXISTS (
 SELECT FROM pg_catalog.pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) acl
 WHERE p.oid='public.guard_direct_message_preferences()'::regprocedure AND acl.grantee=0)
AND NOT EXISTS (
 SELECT FROM pg_catalog.pg_roles r CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) priv
 WHERE r.rolname='service_role'
   AND (NOT has_table_privilege(r.oid,'public.direct_message_conversation_preferences',priv)
        OR NOT has_function_privilege(r.oid,'public.guard_direct_message_preferences()','EXECUTE')))
FROM pg_catalog.pg_class c
WHERE c.oid IN ('public.calendar_booking_records'::regclass,
                'public.direct_message_conversation_preferences'::regclass)
"""

_PROOFS = {
    "scope": _SCOPE,
    "ledger_identity": _LEDGER,
    "ledger_empty": "SELECT NOT EXISTS (SELECT FROM public.schema_migrations)",
    "columns": _COLUMNS,
    "keys": _KEYS,
    "indexes": _INDEXES,
    "provider_v2": _PROVIDER,
    "triggers": _TRIGGERS,
    "access": _ACCESS,
}


async def verify(connection: Any) -> dict:
    """Require one existing read-only snapshot. Return no database values on failure."""
    if connection.is_in_transaction() is not True:
        raise ValueError("dark_schema_transaction_required")
    for name, query in _PROOFS.items():
        if await connection.fetchval(query, timeout=5) is not True:
            raise ValueError(f"dark_schema_{name}")
    rows = await connection.fetch(_CONSTRAINTS, [k[1] for k in _CHECKS], timeout=5)
    remaining = dict(_CHECKS)
    for table, name, validated, definition in rows:
        key = (table, name)
        if (
            key not in remaining
            or validated is not True
            or remaining.pop(key) != definition
        ):
            raise ValueError("dark_schema_constraint_drift")
    if remaining:
        raise ValueError("dark_schema_constraint_missing")
    return {
        "kind": "dark-schema-observation",
        "schema_version": 1,
        "effects": [486, 487, 488, 492, 494],
        "provider_contract": 2,
        "trip_limit_hours": 24,
        "ledger_empty": True,
    }
