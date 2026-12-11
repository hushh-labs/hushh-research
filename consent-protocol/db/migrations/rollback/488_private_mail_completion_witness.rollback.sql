-- Preserve accepted receipts, opt-ins and deduplication identities. Disable the
-- owner's opt-in through the reviewed operator flow before rolling back code.
DO $$ BEGIN
  IF EXISTS(SELECT 1 FROM one_referral_mail_witness_operations)
     OR EXISTS(SELECT 1 FROM one_referral_mail_witness_optins) THEN
    RAISE EXCEPTION 'private Mail witness history exists; use a forward correction';
  END IF;
END $$;
-- The additive empty schema is backward compatible and deliberately retained.
