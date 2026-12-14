-- Never destroy a pre-existing Matrix projection or its grants.
-- Restore a reviewed prior definition through an independently approved forward
-- migration under the established owner. This automatic down path is fail closed.
DO $$ BEGIN
  RAISE EXCEPTION '483 rollback refused: preserve existing Matrix definitions and ACLs; approved owner restore required';
END $$;
