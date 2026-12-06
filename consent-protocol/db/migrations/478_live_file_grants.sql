-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- Live File Grants (`snapshot` vs `live`) with monotonic CAS revisions and
-- forward-secrecy DEK rotation flags (`needs_dek_rotation`, `dek_epoch`).
-- Additive, idempotent, replay-safe expansion on top of 477.

CREATE TABLE IF NOT EXISTS public.shared_file_grants (
  grant_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id UUID NOT NULL UNIQUE
    REFERENCES public.pkm_answer_requests (request_id) ON DELETE CASCADE,
  owner_user_id TEXT NOT NULL,
  recipient_user_id TEXT NOT NULL,
  source_file_id TEXT,
  mode TEXT NOT NULL DEFAULT 'snapshot',
  current_revision INTEGER NOT NULL DEFAULT 1,
  current_object_id UUID
    REFERENCES public.shared_cipher_objects (object_id) ON DELETE SET NULL,
  current_sha256 TEXT,
  current_file_name TEXT,
  current_bytes BIGINT,
  dek_epoch INTEGER NOT NULL DEFAULT 1,
  needs_dek_rotation BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'active',
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  revoked_at TIMESTAMPTZ,
  CONSTRAINT shared_file_grants_owner_neq_recipient
    CHECK (owner_user_id <> recipient_user_id),
  CONSTRAINT shared_file_grants_mode_check
    CHECK (mode IN ('snapshot', 'live')),
  CONSTRAINT shared_file_grants_revision_positive
    CHECK (current_revision >= 1),
  CONSTRAINT shared_file_grants_dek_epoch_positive
    CHECK (dek_epoch >= 1),
  CONSTRAINT shared_file_grants_sha256_hex
    CHECK (current_sha256 IS NULL OR current_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT shared_file_grants_bytes_bounds
    CHECK (current_bytes IS NULL OR (current_bytes > 0 AND current_bytes <= 26214400)),
  CONSTRAINT shared_file_grants_status_check
    CHECK (status IN ('active', 'revoked', 'expired')),
  CONSTRAINT shared_file_grants_revoked_at_consistency
    CHECK ((status = 'revoked') = (revoked_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_shared_file_grants_owner_created
  ON public.shared_file_grants (owner_user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_shared_file_grants_owner_source_live
  ON public.shared_file_grants (owner_user_id, source_file_id)
  WHERE status = 'active' AND mode = 'live' AND source_file_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_shared_file_grants_recipient_status
  ON public.shared_file_grants (recipient_user_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_shared_file_grants_object
  ON public.shared_file_grants (current_object_id)
  WHERE current_object_id IS NOT NULL;

ALTER TABLE public.shared_file_grants ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF to_regprocedure('public.install_account_deletion_write_guards()') IS NOT NULL THEN
    PERFORM public.install_account_deletion_write_guards();
  END IF;
END $$;
