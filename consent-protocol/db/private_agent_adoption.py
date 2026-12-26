"""Qualify reviewed predecessor states before immutable lifecycle adoption.

Column, constraint and index predecessors have canonical/parked SQL lineage.
Retained guards come from peer migrations 938/939 (253e89abe8/ac86743508).
Their exact reviewed definitions are compatibility evidence, not new product consent.
The qualification never calls, replaces, disables or removes either guard.
"""

from __future__ import annotations

import hashlib
from typing import TYPE_CHECKING, Callable

from db.area_discovery_adoption import area_discovery_qualification_sql
from db.attempt_email_adoption import attempt_email_qualification_sql
from db.hosted_custody_adoption import hosted_custody_adoption, hosted_custody_recovery_replay
from db.hosted_custody_qualification import UPGRADE_HOST_TRIGGER
from db.mixed_writer_erasure_adoption import mixed_writer_qualification_sql
from db.private_agent_adoption_successors import qualify_private_agent_successors

if TYPE_CHECKING:
    from db.migration_authority import MigrationManifestEntryV2

SOURCE_FILENAME = "420_private_agent_lifecycle_foundation.sql"
SOURCE_SHA256 = "78981e14e2dc4ef0d40a6275f785a5015367ea08d00ab7b4ef352538cb612f2d"
NOTIFICATION_CHECKPOINT_SUCCESSOR_SHA256 = (
    "79585809cc7e6693f9ee49748ce76acb4053a3c16e88058334548cff81b643e0"
)
HOSTED_AZURE_TARGET_CHECK_SHA256 = (
    "c5a37bdd87803d685ecc19cf34b586f763ab59ace212a775ce90c80d1aa63910"
)
HOSTED_AZURE_TARGET_CHECK_DEFINITION = (
    "CHECK (deployment_target IS NULL OR (deployment_target = ANY "
    "(ARRAY['gcp'::text, 'azure'::text, 'user_gcp'::text, 'user_azure'::text, 'null'::text])))"
)
HOSTED_AZURE_NO_OWNER_CLOUD_CHECK = "personal_agent_registry_hosted_azure_no_owner_cloud_check"
HOSTED_AZURE_NO_OWNER_CLOUD_DEFINITION = (
    "CHECK (deployment_target IS DISTINCT FROM 'azure'::text OR user_cloud_project IS NULL "
    "AND user_cloud_region IS NULL AND user_cloud_bootstrap_sa IS NULL "
    "AND user_cloud_authorized_at IS NULL AND user_cloud_tenant_id IS NULL "
    "AND user_cloud_subscription_id IS NULL AND user_cloud_resource_group IS NULL)"
)
HOSTED_ACE_TARGET_CHECK_SHA256 = "f8eb9186b187ea31fb49c71869940a1458b23e548d1d38cd81b74910ca51aaed"
HOSTED_ACE_TARGET_CHECK_DEFINITION = (
    "CHECK (deployment_target IS NULL OR (deployment_target = ANY "
    "(ARRAY['gcp'::text, 'azure'::text, 'ace'::text, 'user_gcp'::text, 'user_azure'::text, 'null'::text])))"
)
HOSTED_ACE_NO_OWNER_CLOUD_CHECK = "personal_agent_registry_hosted_ace_no_owner_cloud_check"
HOSTED_ACE_NO_OWNER_CLOUD_DEFINITION = (
    "CHECK (deployment_target IS DISTINCT FROM 'ace'::text OR user_cloud_project IS NULL "
    "AND user_cloud_region IS NULL AND user_cloud_bootstrap_sa IS NULL "
    "AND user_cloud_authorized_at IS NULL AND user_cloud_tenant_id IS NULL "
    "AND user_cloud_subscription_id IS NULL AND user_cloud_resource_group IS NULL)"
)
# Exact pg_get_triggerdef(oid,true) and pg_get_functiondef(oid) from the reviewed
# legacy schema. No application rows, credentials or consent records are embedded.
GUARDS = (
    (
        "zz_consumer_memory_consent",
        "guard_consumer_memory_consent",
        7,
        "c1cb9e259b708f2d9b04131f37aba667a16f6641167c725a47bf2633a3c0addf",
        "2ccca2cea80161124e4394a01ae7b250f23b1ee2d25a23f8658cb23a6047fb03",
        "ARRAY['search_path=public']::text[]",
    ),
    (
        "zz_preserve_consumer_memory_consent",
        "preserve_consumer_memory_consent",
        27,
        "f922fa8b6b4e7ef41ee16a771c3903f4094e0524c3de590525727c01cd057ae5",
        "1b09276b80d8f10582587ea4d12512b14f05055c6ef77612e37b000a1646668b",
        "NULL::text[]",
    ),
)
_INVENTORY_START = " IF EXISTS(SELECT 1 FROM (SELECT c.relname,t.tgname FROM pg_trigger t "
_INVENTORY_END = "THEN RAISE EXCEPTION 'Unqualified private-agent triggers'; END IF;"
_ANCHOR = "('consent_audit','zz_personal_agent_renewal_authority'),"


def _shared_authority_qualification_sql() -> str:
    """Qualify migration423's exact successor without rewriting published420."""
    return """DO $shared_authority_adoption$
DECLARE installed record;
BEGIN
 LOCK TABLE public.account_deletion_tombstones IN SHARE UPDATE EXCLUSIVE MODE;
 IF to_regprocedure('public.account_provider_cleanup_contract_version()') IS NULL
  AND to_regprocedure('public.guard_account_shared_provider_authority()') IS NULL
  AND NOT EXISTS(SELECT 1 FROM pg_trigger WHERE
   tgrelid='public.account_deletion_tombstones'::regclass AND tgname='account_shared_provider_authority')
 THEN RETURN; END IF;
 SELECT t.*,p.prosecdef,p.proconfig,pg_get_functiondef(p.oid) AS body,
  pg_get_triggerdef(t.oid,true) AS definition INTO installed
 FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
 WHERE t.tgrelid='public.account_deletion_tombstones'::regclass
 AND t.tgname='account_shared_provider_authority';
 IF NOT FOUND OR installed.tgenabled<>'O' OR installed.tgisinternal
 OR installed.tgtype<>23 OR installed.tgnargs<>0 OR installed.tgqual IS NOT NULL
 OR installed.tgfoid IS DISTINCT FROM to_regprocedure('public.guard_account_shared_provider_authority()')::oid
 OR installed.prosecdef OR installed.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, public']::text[]
 OR encode(sha256(convert_to(installed.body,'UTF8')),'hex')<>'17dd4b27470399679744160db4e58f398269ca1f450dfaa9b4ddc692c99cd1c5'
 OR encode(sha256(convert_to(installed.definition,'UTF8')),'hex')<>'575bfb26880fb7bfab0b21504735b1c0ef61123e51fdc74c72f4ddc63d36a357'
 OR encode(sha256(convert_to(pg_get_functiondef(to_regprocedure('public.account_provider_cleanup_contract_version()')),'UTF8')),'hex') IS DISTINCT FROM 'fa80a7519c272438cc2bd54a0468a361c14687f465b12e5a07c54ce0a618e2ad' THEN
  RAISE EXCEPTION 'Unqualified shared provider authority successor';
 END IF;
END
$shared_authority_adoption$;
"""


def _qualification_sql() -> str:
    values = ",\n".join(
        f"('{name}','{function}',{kind},'{trigger_hash}','{function_hash}',{config})"
        for name, function, kind, trigger_hash, function_hash, config in GUARDS
    )
    return f"""DO $private_agent_adoption$
DECLARE spec record; installed record; found_count integer;
BEGIN
 -- Fence trigger installation even when neither legacy trigger is present.
 -- Ordinary row writes remain compatible; runner lock_timeout bounds the wait.
 IF to_regclass('public.consent_audit') IS NOT NULL THEN
  LOCK TABLE public.consent_audit IN SHARE UPDATE EXCLUSIVE MODE;
 END IF;
 SELECT count(*) INTO found_count FROM pg_trigger t
 WHERE t.tgrelid=to_regclass('public.consent_audit')
  AND t.tgname IN ('zz_consumer_memory_consent','zz_preserve_consumer_memory_consent');
 IF found_count=0
  AND to_regclass('public.consumer_mcp_connections') IS NULL
  AND to_regprocedure('public.guard_consumer_memory_consent()') IS NULL
  AND to_regprocedure('public.preserve_consumer_memory_consent()') IS NULL
 THEN RETURN; END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_class
   WHERE oid=to_regclass('public.consumer_mcp_connections')
    AND relkind='r' AND relpersistence='p') THEN
  RAISE EXCEPTION 'Missing legacy consumer consent relation';
 END IF;
 IF found_count<>2 THEN RAISE EXCEPTION 'Incomplete legacy consumer consent guards'; END IF;
 FOR spec IN SELECT * FROM (VALUES {values})
  AS expected(name,function_name,kind,trigger_hash,function_hash,configuration) LOOP
  SELECT t.*,p.prosecdef,p.proconfig,p.proname,p.proowner,p.proleakproof,
   n.nspname AS function_schema,
   pg_get_triggerdef(t.oid,true) AS trigger_definition,
   pg_get_functiondef(p.oid) AS function_definition INTO installed
  FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
  JOIN pg_namespace n ON n.oid=p.pronamespace
  WHERE t.tgrelid='public.consent_audit'::regclass AND t.tgname=spec.name;
  IF NOT FOUND OR installed.tgisinternal OR installed.tgparentid<>0
   OR installed.tgenabled<>'O' OR installed.tgtype<>spec.kind
   OR installed.tgnargs<>0 OR installed.tgargs<>''::bytea
   OR installed.tgattr::text<>'' OR installed.tgconstraint<>0
   OR installed.tgdeferrable OR installed.tginitdeferred
   OR installed.tgqual IS NOT NULL OR installed.tgoldtable IS NOT NULL
   OR installed.tgnewtable IS NOT NULL OR installed.function_schema<>'public'
   OR installed.proname<>spec.function_name OR installed.prosecdef
   OR installed.proleakproof OR installed.proowner IS DISTINCT FROM
     (SELECT relowner FROM pg_class WHERE oid='public.consent_audit'::regclass)
   OR installed.proconfig IS DISTINCT FROM spec.configuration
   OR installed.tgfoid IS DISTINCT FROM
     to_regprocedure(format('public.%I()',spec.function_name))::oid
   OR encode(sha256(convert_to(installed.trigger_definition,'UTF8')),'hex')<>spec.trigger_hash
   OR encode(sha256(convert_to(installed.function_definition,'UTF8')),'hex')<>spec.function_hash
   OR (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
       WHERE n.nspname='public' AND p.proname=spec.function_name)<>1 THEN
   RAISE EXCEPTION 'Unqualified legacy consumer consent guard: %',spec.name;
  END IF;
 END LOOP;
END
$private_agent_adoption$;
"""


HISTORY_CHECK = "byoc_setup_authorization_history_object"
HISTORY_DEFINITION = "CHECK (jsonb_typeof(authorization_attempts) = 'object'::text) NOT VALID"


def _authorization_attempts_sql() -> str:
    """Retain SQLNULL as JSONnull, with unknown histories immutable on reuse."""
    return """DO $authorization_attempts_adoption$
DECLARE relation regclass; column_state record; retained record; has_check boolean;
BEGIN
 relation:=to_regclass('public.byoc_setup_jobs');
 IF relation IS NULL THEN RETURN; END IF;
 LOCK TABLE public.byoc_setup_jobs IN SHARE UPDATE EXCLUSIVE MODE;
 SELECT a.attnum,a.atttypid,a.atttypmod,a.attndims,a.attnotnull,a.attidentity,a.attgenerated,
  d.oid AS default_oid,pg_get_expr(d.adbin,d.adrelid,true) AS default_expression
  INTO column_state FROM pg_attribute a
  LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
  WHERE a.attrelid=relation AND a.attname='authorization_attempts'
   AND a.attnum>0 AND NOT a.attisdropped;
 IF NOT FOUND THEN RETURN; END IF;
 IF column_state.atttypid<>'pg_catalog.jsonb'::regtype OR column_state.atttypmod<>-1
  OR column_state.attndims<>0 OR column_state.attidentity<>''
  OR column_state.attgenerated<>'' THEN
  RAISE EXCEPTION 'Unqualified legacy authorization_attempts column';
 END IF;
 SELECT k.*,pg_get_constraintdef(k.oid,true) AS definition INTO retained
  FROM pg_constraint k WHERE k.conrelid=relation AND k.conname='@CHECK@';
 has_check:=FOUND;
 IF has_check AND (retained.contype<>'c' OR retained.convalidated
  OR retained.condeferrable OR retained.condeferred OR retained.connoinherit
  OR NOT retained.conislocal OR retained.coninhcount<>0 OR retained.conparentid<>0
  OR retained.conkey IS DISTINCT FROM ARRAY[column_state.attnum]::smallint[]
  OR retained.definition IS DISTINCT FROM $definition$@DEFINITION@$definition$) THEN
  RAISE EXCEPTION 'Unqualified authorization_attempts retention check';
 END IF;
 IF column_state.attnotnull AND column_state.default_expression=$empty_default$'{}'::jsonb$empty_default$ THEN
  IF NOT has_check AND EXISTS(SELECT 1 FROM public.byoc_setup_jobs
   WHERE authorization_attempts='null'::jsonb) THEN
   RAISE EXCEPTION 'Missing authorization_attempts retention check';
  END IF;
  RETURN;
 END IF;
 IF column_state.attnotnull OR column_state.default_oid IS NOT NULL THEN
  RAISE EXCEPTION 'Unqualified legacy authorization_attempts column';
 END IF;
 -- Installed row guards retain authority. Their refusal aborts, never bypasses.
 LOCK TABLE public.byoc_setup_jobs IN ACCESS EXCLUSIVE MODE;
 UPDATE public.byoc_setup_jobs SET authorization_attempts='null'::jsonb
  WHERE authorization_attempts IS NULL;
 ALTER TABLE public.byoc_setup_jobs ALTER COLUMN authorization_attempts
  SET DEFAULT '{}'::jsonb, ALTER COLUMN authorization_attempts SET NOT NULL;
 IF NOT has_check THEN
  ALTER TABLE public.byoc_setup_jobs ADD CONSTRAINT @CHECK@
   CHECK(jsonb_typeof(authorization_attempts)='object') NOT VALID;
 END IF;
END
$authorization_attempts_adoption$;
""".replace("@CHECK@", HISTORY_CHECK).replace("@DEFINITION@", HISTORY_DEFINITION)


def _notification_checkpoint_successor_qualification_sql() -> str:
    """Pin the corrected 976 validator and its callable-security contract around 420."""
    return f"""DO $notification_checkpoint_successor$
DECLARE observed record; service_role_oid oid; acl_count integer;
BEGIN
 IF to_regprocedure('public.valid_personal_agent_notification_checkpoint(jsonb,jsonb,jsonb)') IS NULL THEN
  RETURN;
 END IF;
 SELECT p.*,l.lanname,
  encode(sha256(convert_to(pg_get_functiondef(p.oid),'UTF8')),'hex') AS definition_sha256,
  pg_get_function_identity_arguments(p.oid) AS identity_arguments
 INTO observed FROM pg_proc p JOIN pg_language l ON l.oid=p.prolang
 WHERE p.oid='public.valid_personal_agent_notification_checkpoint(jsonb,jsonb,jsonb)'::regprocedure;
 -- The canonical predecessor remains governed by 420's original exact hash guard.
 IF observed.definition_sha256<>'{NOTIFICATION_CHECKPOINT_SUCCESSOR_SHA256}' THEN RETURN; END IF;
 SELECT oid INTO service_role_oid FROM pg_roles WHERE rolname='service_role';
 SELECT count(*) INTO acl_count FROM aclexplode(observed.proacl);
 IF observed.identity_arguments IS DISTINCT FROM 'snapshot jsonb, checkpoint jsonb, previous jsonb'
  OR observed.lanname IS DISTINCT FROM 'plpgsql' OR observed.prorettype IS DISTINCT FROM 'boolean'::regtype
  OR observed.prosecdef OR observed.proleakproof OR observed.proisstrict OR observed.proretset
  OR observed.provolatile IS DISTINCT FROM 'i' OR observed.proparallel IS DISTINCT FROM 'u'
  OR observed.proconfig IS DISTINCT FROM ARRAY['search_path=public']::text[]
  OR observed.proacl IS NULL OR acl_count<>(1+CASE WHEN service_role_oid IS NULL THEN 0 ELSE 1 END)
  OR NOT EXISTS(SELECT 1 FROM aclexplode(observed.proacl) a
   WHERE a.grantee=observed.proowner AND a.grantor=observed.proowner
    AND a.privilege_type='EXECUTE' AND NOT a.is_grantable)
  OR (service_role_oid IS NOT NULL AND NOT EXISTS(SELECT 1 FROM aclexplode(observed.proacl) a
   WHERE a.grantee=service_role_oid AND a.grantor=observed.proowner
    AND a.privilege_type='EXECUTE' AND NOT a.is_grantable))
  OR EXISTS(SELECT 1 FROM aclexplode(observed.proacl) a
   WHERE a.grantee NOT IN (observed.proowner,coalesce(service_role_oid,observed.proowner))
    OR a.privilege_type IS DISTINCT FROM 'EXECUTE' OR a.is_grantable) THEN
  RAISE EXCEPTION 'Unqualified GCP notification checkpoint successor';
 END IF;
END
$notification_checkpoint_successor$;
"""


def _retain_notification_checkpoint_successor(sql: str) -> str:
    """Admit only the immutable, catalog-qualified successor through 420 replay."""
    from db.migration_authority import MigrationAuthorityError

    anchor = (
        "NOT IN ('e303b67c00e3bef54a0a3a2d1ca7138e6a237df539fc8193373c27db56c0313f') THEN\n"
        "  RAISE EXCEPTION 'Unqualified schema drift: valid_personal_agent_notification_checkpoint'"
    )
    if sql.count(anchor) != 1:
        raise MigrationAuthorityError("Private-agent notification successor guard changed")
    allowed = (
        "NOT IN ('e303b67c00e3bef54a0a3a2d1ca7138e6a237df539fc8193373c27db56c0313f',"
        f"'{NOTIFICATION_CHECKPOINT_SUCCESSOR_SHA256}') THEN\n"
        "  RAISE EXCEPTION 'Unqualified schema drift: valid_personal_agent_notification_checkpoint'"
    )
    return sql.replace(anchor, allowed, 1)


# Parked906/907/904 predecessors;420 retains the948/916/913 successors.
_PREDECESSORS = (
    (
        "personal_agent_registry",
        "personal_agent_registry_deployment_target_check",
        "c",
        "CHECK (deployment_target IS NULL OR (deployment_target = ANY (ARRAY['gcp'::text, 'user_gcp'::text, 'anypoint'::text, 'null'::text])))",
        "15c9243d622f15d2ca2690cb232af88e3e51b5d586e72042b9000177cc4cc300,"
        + HOSTED_AZURE_TARGET_CHECK_SHA256
        + ","
        + HOSTED_ACE_TARGET_CHECK_SHA256,
        "deployment_target",
    ),
    (
        "personal_agent_registry",
        "personal_agent_registry_model_credential_mode_check",
        "c",
        "CHECK (model_credential_mode IS NULL OR (model_credential_mode = ANY (ARRAY['user_adc'::text, 'byok_per_turn'::text, 'fleet_adc'::text])))",
        "03b2cc3705300b7115c1806556abb0ec275507605d4653efa52555c7e1d02ef3",
        "model_credential_mode",
    ),
    (
        "personal_agent_registry",
        "personal_agent_registry_status_check",
        "c",
        "CHECK (status = ANY (ARRAY['unprovisioned'::text, 'pending'::text, 'provisioning'::text, 'connecting'::text, 'provisioned'::text, 'provisioning_failed'::text, 'reaped'::text]))",
        "e95bfe7efd8c4c91b3f2ccc2d1defc567ad10a3dcc7734007d1828b9d333c18f",
        "status",
    ),
    (
        "consent_audit_receipts",
        "consent_audit_receipts_subject_id_hash_key",
        "u",
        "UNIQUE (subject_id, hash)",
        "",
        "subject_id,hash",
    ),
    (
        "consent_audit_receipts",
        "consent_audit_receipts_subject_id_seq_key",
        "u",
        "UNIQUE (subject_id, seq)",
        "",
        "subject_id,seq",
    ),
)


def _predecessor_constraints_sql() -> str:
    values = ",\n".join(
        "(" + ",".join("'" + value.replace("'", "''") + "'" for value in spec) + ")"
        for spec in _PREDECESSORS
    )
    return (
        """DO $private_agent_predecessors$
DECLARE spec record; relation regclass; retained record; backing record; columns text[];
 preledger boolean:=false; retired_receipt_uniques integer:=0; retired_receipt_index boolean:=false;
BEGIN
 @RECEIPT_STATE@
 FOR spec IN SELECT * FROM (VALUES @VALUES@)
  AS expected(table_name,name,kind,definition,successor_hash,columns) LOOP
  relation:=to_regclass(format('public.%I',spec.table_name));
  IF relation IS NULL THEN CONTINUE; END IF;
  EXECUTE format('LOCK TABLE public.%I IN SHARE UPDATE EXCLUSIVE MODE',spec.table_name);
  SELECT k.*,pg_get_constraintdef(k.oid,true) AS definition INTO retained
   FROM pg_constraint k WHERE k.conrelid=relation AND k.conname=spec.name;
  IF NOT FOUND THEN CONTINUE; END IF;
  SELECT array_agg(a.attname::text ORDER BY x.position) INTO columns
   FROM unnest(retained.conkey) WITH ORDINALITY x(attribute,position)
   JOIN pg_attribute a ON a.attrelid=relation AND a.attnum=x.attribute;
  IF retained.contype::text<>spec.kind OR NOT retained.convalidated
   OR retained.condeferrable OR retained.condeferred
   OR retained.connoinherit IS DISTINCT FROM (spec.kind='u')
   OR NOT retained.conislocal OR retained.coninhcount<>0 OR retained.conparentid<>0
   OR columns IS DISTINCT FROM string_to_array(spec.columns,',') THEN
   RAISE EXCEPTION 'Unqualified private-agent predecessor: %',spec.name;
  END IF;
  IF retained.definition IS DISTINCT FROM spec.definition THEN
   IF encode(sha256(convert_to(retained.definition,'UTF8')),'hex')=ANY(string_to_array(spec.successor_hash,',')) THEN
    CONTINUE;
   END IF;
   RAISE EXCEPTION 'Unqualified private-agent predecessor: %',spec.name;
  END IF;
  IF spec.kind='u' THEN
   SELECT i.*,pg_get_indexdef(i.indexrelid) AS definition INTO backing
    FROM pg_index i WHERE i.indexrelid=retained.conindid AND i.indrelid=relation;
   IF NOT FOUND OR NOT backing.indisunique OR NOT backing.indisvalid
    OR NOT backing.indisready OR NOT backing.indislive OR backing.indisprimary
    OR backing.indisexclusion OR backing.indisreplident OR backing.indisclustered
    OR backing.indnatts<>2 OR backing.indnkeyatts<>2
    OR backing.indexprs IS NOT NULL OR backing.indpred IS NOT NULL
    OR backing.indkey::text<>array_to_string(retained.conkey,' ')
    OR backing.definition IS DISTINCT FROM format(
     'CREATE UNIQUE INDEX %I ON public.%I USING btree (%s)',
     spec.name,spec.table_name,replace(spec.columns,',',', ')) THEN
    RAISE EXCEPTION 'Unqualified private-agent predecessor index: %',spec.name;
   END IF;
  END IF;
  EXECUTE format('LOCK TABLE public.%I IN ACCESS EXCLUSIVE MODE',spec.table_name);
  IF spec.name='personal_agent_registry_deployment_target_check'
   AND EXISTS(SELECT 1 FROM public.personal_agent_registry WHERE deployment_target='anypoint') THEN
   RAISE EXCEPTION 'Unqualified anypoint placement before private-agent adoption';
  END IF;
  EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I',spec.table_name,spec.name);
  IF spec.kind='u' THEN retired_receipt_uniques:=retired_receipt_uniques+1; END IF;
 END LOOP;
 @RECEIPT_LEDGER@
END
$private_agent_predecessors$;
""".replace("@VALUES@", values)
        .replace("@RECEIPT_STATE@", _preledger_state_sql())
        .replace("@RECEIPT_LEDGER@", _preledger_finish_sql())
    )


def _predecessor_index_sql() -> str:
    return """<<receipt_index_adoption>>
DECLARE relation regclass; retained record; signature text;
BEGIN
 relation:=to_regclass('public.idx_consent_audit_receipts_subject');
 IF relation IS NULL THEN EXIT receipt_index_adoption; END IF;
 LOCK TABLE public.consent_audit_receipts IN SHARE UPDATE EXCLUSIVE MODE;
 SELECT i.*,pg_get_indexdef(i.indexrelid) AS definition INTO retained
  FROM pg_index i WHERE i.indexrelid=relation
   AND i.indrelid='public.consent_audit_receipts'::regclass;
 IF NOT FOUND THEN RAISE EXCEPTION 'Unqualified private-agent receipt index'; END IF;
 signature:=encode(sha256(convert_to(retained.definition,'UTF8')),'hex');
 IF NOT retained.indisvalid OR NOT retained.indisready OR NOT retained.indislive
  OR retained.indisunique OR retained.indisprimary OR retained.indisexclusion
  OR retained.indisreplident OR retained.indisclustered OR retained.indexprs IS NOT NULL
  OR retained.indpred IS NOT NULL OR retained.indnatts<>retained.indnkeyatts
  OR EXISTS(SELECT 1 FROM pg_constraint WHERE conindid=relation) THEN
  RAISE EXCEPTION 'Unqualified private-agent receipt index';
 END IF;
 IF signature='d9c1519f6ac0529791dfa55dd00d62de8a6a9b4de6a9bf7bd264bc8bc0debbb5' THEN EXIT receipt_index_adoption; END IF;
 IF signature<>'ceef0869d7a7093723742f8eb018a34a78b18a1af11a797ea3a2769a1858c3dd' THEN
  RAISE EXCEPTION 'Unqualified private-agent receipt index';
 END IF;
 LOCK TABLE public.consent_audit_receipts IN ACCESS EXCLUSIVE MODE;
 DROP INDEX public.idx_consent_audit_receipts_subject;
 retired_receipt_index:=true;
END receipt_index_adoption;
"""


def _preledger_state_sql() -> str:
    return """IF to_regclass('public.consent_audit_receipts') IS NOT NULL THEN
 LOCK TABLE public.consent_audit_receipts IN SHARE UPDATE EXCLUSIVE MODE;
 preledger:=NOT EXISTS(SELECT 1 FROM pg_attribute
  WHERE attrelid='public.consent_audit_receipts'::regclass AND attname='ledger'
   AND attnum>0 AND NOT attisdropped);
END IF;
""" + _predecessor_index_sql()


def _preledger_finish_sql() -> str:
    return """IF preledger THEN
 IF retired_receipt_uniques<>2 OR NOT retired_receipt_index THEN
  RAISE EXCEPTION 'Incomplete pre-ledger consent receipt predecessor';
 END IF;
 --913 supplies a namespace, never a signature or a consent decision.
 ALTER TABLE public.consent_audit_receipts ADD COLUMN ledger text NOT NULL DEFAULT 'consent';
END IF;
"""


def _retention_inventory_sql(sql: str) -> str:
    from db.migration_authority import MigrationAuthorityError

    lines = [
        line
        for line in sql.splitlines()
        if line.startswith(" IF EXISTS(SELECT 1 FROM pg_constraint k JOIN pg_class c")
        and line.endswith(
            "THEN RAISE EXCEPTION 'Unqualified private-agent constraint drift'; END IF;"
        )
    ]
    anchor = ") expected(t,name,definition,validated)"
    if len(lines) != 1 or lines[0].count(anchor) != 1:
        raise MigrationAuthorityError("Private-agent adoption constraint inventory changed")
    definition = HISTORY_DEFINITION.replace("'", "''")
    target_def = HOSTED_AZURE_TARGET_CHECK_DEFINITION.replace("'", "''")
    no_owner_def = HOSTED_AZURE_NO_OWNER_CLOUD_DEFINITION.replace("'", "''")
    ace_target_def = HOSTED_ACE_TARGET_CHECK_DEFINITION.replace("'", "''")
    ace_no_owner_def = HOSTED_ACE_NO_OWNER_CLOUD_DEFINITION.replace("'", "''")
    extra = (
        f",('byoc_setup_jobs','{HISTORY_CHECK}','{definition}',false)"
        f",('personal_agent_registry','personal_agent_registry_deployment_target_check','{target_def}',true)"
        f",('personal_agent_registry','{HOSTED_AZURE_NO_OWNER_CLOUD_CHECK}','{no_owner_def}',true)"
        f",('personal_agent_registry','personal_agent_registry_deployment_target_check','{ace_target_def}',true)"
        f",('personal_agent_registry','{HOSTED_ACE_NO_OWNER_CLOUD_CHECK}','{ace_no_owner_def}',true)"
    )
    return sql.replace(lines[0], lines[0].replace(anchor, extra + anchor), 1)


def private_agent_adoption_sql(entry: MigrationManifestEntryV2) -> str:
    """Retain immutable history while qualifying reviewed adoption states."""
    from db.migration_authority import MigrationAuthorityError

    checksum = hashlib.sha256(entry.sql.encode("utf-8")).hexdigest()
    if (
        entry.migration_id != "420"
        or entry.filename != SOURCE_FILENAME
        or checksum != SOURCE_SHA256
        or entry.checksum_sha256 != checksum
    ):
        raise MigrationAuthorityError("Private-agent adoption source checksum changed")
    inventory = [
        line
        for line in entry.sql.splitlines()
        if line.startswith(_INVENTORY_START) and line.endswith(_INVENTORY_END)
    ]
    if len(inventory) != 1 or inventory[0].count(_ANCHOR) != 1:
        raise MigrationAuthorityError("Private-agent adoption inventory source shape changed")
    additions = "".join(f"('consent_audit','{spec[0]}')," for spec in GUARDS)
    additions += "('account_deletion_tombstones','account_shared_provider_authority'),"
    additions += "('account_deletion_tombstones','one_area_discovery_erasure'),"
    additions += f"('personal_agent_registry','{UPGRADE_HOST_TRIGGER}'),"
    additions += "('account_deletion_tombstones','one_attempt_email_erasure'),"
    additions += "('account_deletion_tombstones','erase_mixed_writer_owner_rows'),"
    block = f"DO $pod_414$\nBEGIN\n{inventory[0]}\nEND\n$pod_414$;"
    if entry.sql.count(block) != 1:
        raise MigrationAuthorityError("Private-agent adoption inventory block changed")
    column_anchor = "DO $pod_414$\nBEGIN\n IF EXISTS(SELECT 1 FROM pg_attribute a JOIN pg_class c"
    if entry.sql.count(column_anchor) != 1:
        raise MigrationAuthorityError("Private-agent adoption column inventory changed")
    preparation = _authorization_attempts_sql() + _predecessor_constraints_sql()
    sql = _retain_notification_checkpoint_successor(entry.sql)
    sql = sql.replace(column_anchor, preparation + column_anchor, 1)
    sql = hosted_custody_adoption(_retention_inventory_sql(sql))
    sql = qualify_private_agent_successors(sql)
    qualified = block.replace(_ANCHOR, _ANCHOR + additions)
    if not entry.sql.rstrip().endswith("COMMIT;"):
        raise MigrationAuthorityError("Private-agent adoption transaction source changed")
    guards = (
        _notification_checkpoint_successor_qualification_sql()
        + _qualification_sql()
        + _shared_authority_qualification_sql()
        + area_discovery_qualification_sql()
        + attempt_email_qualification_sql()
        + mixed_writer_qualification_sql()
    )
    adapted = sql.replace(block, guards + qualified, 1)
    before_commit, commit = adapted.rsplit("COMMIT;", 1)
    return before_commit + guards + "COMMIT;" + commit


def _matrix_reader_adoption_sql(entry: MigrationManifestEntryV2) -> str:
    """Keep an exact Matrix successor while retaining 483's ownership and ACL checks."""
    from db.migration_authority import MigrationAuthorityError

    checksum = hashlib.sha256(entry.sql.encode("utf-8")).hexdigest()
    if (
        entry.filename != "483_one_matrix_referral_period_reader.sql"
        or checksum != "647c1c830c6da189af19730715201c02f468a9dda73f6804bb7efb9cfcb641e1"
        or entry.checksum_sha256 != checksum
    ):
        raise MigrationAuthorityError("Matrix reader adoption source checksum changed")

    # Matrix b69d7e2f7794083e4c836bb4cc71cab9351d5953, src/server/referral-rankings.sql.
    # Match complete definitions in the three signature slots declared by 483. Merely
    # adding a body hash to the predecessor set would reinstall the older viewer.
    # PostgreSQL preserves the installer's line endings inside dollar-quoted bodies.
    # Pin each entire release (LF or UAT's CRLF). Never normalize stored SQL or
    # accept a mix of functions from different installations.
    qualification = """
  SELECT array_agg(encode(sha256(convert_to(pg_get_functiondef(id), 'UTF8')), 'hex')
                   ORDER BY position) IN (
    ARRAY[
      '5655f7ae82d5f035372f6f80bf591460bfcf342bd8a4ced684f341cc6fa850ac',
      'aa015de47404cc28679dc0bea4e0f1357049936359099358c6897cb6dca5787b',
      '601fa554533b7843b002166225b978b7e98168218d3be844508d4014b5411c5b'
    ],
    ARRAY[
      '7c4dd4c7ca2d20707b4c7b14e1cf989216ce6dbc4c742ca18d14fad394c4ef63',
      'a01aacb67244ca9264b86ee3b1473b1d68e0f8410a7c3a562f30de65ef761b5d',
      'eb8886e9efd4d332e8aa725b89d310413cee0c1586440bb63e5fa02d541d1ec1'
    ]
  ) INTO preserve_reader
  FROM unnest(object_ids) WITH ORDINALITY AS signatures(id, position);
"""
    preflight, payload = entry.sql.split("END $matrix483_preflight$;", 1)
    payload, postflight = payload.split("DO $matrix483_postflight$", 1)
    guard = "  IF EXISTS (SELECT 1 FROM pg_proc WHERE oid=ANY(object_ids) AND ("
    preflight = (
        preflight.replace("DECLARE", "DECLARE\n  preserve_reader boolean;", 1)
        .replace(guard, qualification + guard, 1)
        .replace("OR md5(prosrc) NOT IN", "OR (NOT preserve_reader AND md5(prosrc) NOT IN", 1)
        .replace(
            "     OR EXISTS (SELECT 1 FROM aclexplode",
            "     ) OR EXISTS (SELECT 1 FROM aclexplode",
            1,
        )
    )
    return (
        preflight
        + "  IF NOT preserve_reader THEN\n"
        + payload
        + "\n  END IF;\nEND $matrix483_preflight$;\nDO $matrix483_postflight$"
        + postflight
    )


def execution_sql(
    entry: MigrationManifestEntryV2,
    *,
    replay: Callable[[MigrationManifestEntryV2], str] | None = None,
) -> str:
    """Adapt pending migrations in either executing mode; caller keeps observe/skip gates."""
    from db import firebase_erasure_adoption as firebase_erasure
    from db import private_agent_adoption_successors as retirement
    from db.legacy_cloud_removal_adoption import installation_sql, preserve_successor

    if entry.migration_id == "483":
        return _matrix_reader_adoption_sql(entry)
    if entry.migration_id == "988":
        return retirement.installation_sql(entry)
    if entry.migration_id == "987":
        return firebase_erasure.installation_sql(entry)
    if entry.migration_id in {"418", "419", "437"}:
        return retirement.adoption_sql(entry, firebase_erasure.replay_sql(entry))

    if entry.migration_id in {"985", "986"}:
        return installation_sql(entry)
    if entry.migration_id == "420":
        return retirement.adoption_sql(
            entry,
            firebase_erasure.adoption_sql(
                preserve_successor(entry, private_agent_adoption_sql(entry))
            ),
        )
    sql = replay(entry) if replay is not None else entry.sql
    return (
        retirement.adoption_sql(
            entry, preserve_successor(entry, hosted_custody_recovery_replay(entry, sql))
        )
        if entry.migration_id == "421"
        else sql
    )
