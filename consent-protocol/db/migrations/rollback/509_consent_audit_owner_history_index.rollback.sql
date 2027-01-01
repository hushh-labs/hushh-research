-- Drop only the access path; retain every audit event.
DROP INDEX CONCURRENTLY IF EXISTS public.idx_consent_audit_owner_issued_id;
