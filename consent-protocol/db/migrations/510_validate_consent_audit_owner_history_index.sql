-- 509 runs outside a transaction. Qualify the installed index before recording
-- success: a failed concurrent build or a same-name object can survive a retry.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
    JOIN pg_catalog.pg_am am ON am.oid = c.relam
    WHERE i.indexrelid = pg_catalog.to_regclass('public.idx_consent_audit_owner_issued_id')
      AND i.indrelid = 'public.consent_audit'::regclass
      AND c.relkind = 'i' AND am.amname = 'btree'
      AND i.indisvalid AND i.indisready AND i.indislive
      AND NOT i.indisunique AND NOT i.indisexclusion
      AND i.indnkeyatts = 3 AND i.indnatts = 3
      AND i.indexprs IS NULL AND i.indpred IS NULL
      -- The full deparsed definition also pins column order, sort/null ordering,
      -- default operator classes and collations, and the absence of storage options.
      AND pg_catalog.pg_get_indexdef(i.indexrelid) =
          'CREATE INDEX idx_consent_audit_owner_issued_id ON public.consent_audit USING btree (user_id, issued_at DESC, id DESC)'
  ) THEN
    RAISE EXCEPTION 'Consent audit owner history index missing, invalid or incompatible; inspect and repair migration 509 before retrying 510';
  END IF;
END;
$$;
