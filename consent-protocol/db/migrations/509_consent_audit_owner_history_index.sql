-- migration: transactional=false
-- Seek directly into one owner's ledger, including timestamps shared by multiple events.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_consent_audit_owner_issued_id
  ON public.consent_audit (user_id, issued_at DESC, id DESC);
