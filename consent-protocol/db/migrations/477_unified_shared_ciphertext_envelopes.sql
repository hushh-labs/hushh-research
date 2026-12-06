-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- Unified Shared Ciphertext Object Store and per-recipient wrapped-DEK envelopes
-- for open-ended peer file sharing (`<= 25 MB` single-file binary ciphertext stored
-- in soft-delete-disabled object storage with `< 1 KB` wrapped DEK envelopes).
-- Additive, idempotent, replay-safe expansion on top of 476.

CREATE TABLE IF NOT EXISTS public.shared_cipher_objects (
  object_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id TEXT NOT NULL,
  bucket TEXT NOT NULL,
  bucket_identity TEXT NOT NULL,
  object_key TEXT NOT NULL UNIQUE,
  generation TEXT,
  sha256 TEXT NOT NULL,
  plaintext_bytes BIGINT NOT NULL,
  ciphertext_bytes BIGINT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  state TEXT NOT NULL DEFAULT 'staging',
  active_ref_count INTEGER NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  staging_expires_at TIMESTAMPTZ NOT NULL,
  delete_attempts INTEGER NOT NULL DEFAULT 0,
  last_delete_error TEXT,
  next_retry_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  committed_at TIMESTAMPTZ,
  deleted_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT shared_cipher_objects_bucket_identity_hex
    CHECK (bucket_identity ~ '^[0-9a-f]{64}$'),
  CONSTRAINT shared_cipher_objects_sha256_hex
    CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT shared_cipher_objects_plaintext_bounds
    CHECK (plaintext_bytes > 0 AND plaintext_bytes <= 26214400),
  CONSTRAINT shared_cipher_objects_ciphertext_bounds
    CHECK (ciphertext_bytes >= 28 AND ciphertext_bytes <= 26345472),
  CONSTRAINT shared_cipher_objects_state_check
    CHECK (state IN ('staging', 'active', 'deleting', 'deleted', 'delete_failed')),
  CONSTRAINT shared_cipher_objects_ref_count_nonneg
    CHECK (active_ref_count >= 0 AND active_ref_count <= 50),
  CONSTRAINT shared_cipher_objects_delete_attempts_nonneg
    CHECK (delete_attempts >= 0),
  CONSTRAINT shared_cipher_objects_deleted_at_consistency
    CHECK ((state = 'deleted') = (deleted_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_shared_cipher_objects_owner_state
  ON public.shared_cipher_objects (owner_user_id, state)
  WHERE state IN ('staging', 'active', 'deleting', 'delete_failed');

CREATE INDEX IF NOT EXISTS idx_shared_cipher_objects_reap_staging
  ON public.shared_cipher_objects (staging_expires_at)
  WHERE state = 'staging';

CREATE INDEX IF NOT EXISTS idx_shared_cipher_objects_reap_active
  ON public.shared_cipher_objects (expires_at)
  WHERE state = 'active';

CREATE INDEX IF NOT EXISTS idx_shared_cipher_objects_reap_delete
  ON public.shared_cipher_objects (next_retry_at)
  WHERE state IN ('deleting', 'delete_failed');

CREATE TABLE IF NOT EXISTS public.shared_cipher_envelopes (
  envelope_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id UUID NOT NULL UNIQUE
    REFERENCES public.pkm_answer_requests (request_id) ON DELETE CASCADE,
  object_id UUID NOT NULL
    REFERENCES public.shared_cipher_objects (object_id) ON DELETE RESTRICT,
  owner_user_id TEXT NOT NULL,
  recipient_user_id TEXT NOT NULL,
  recipient_key_id TEXT NOT NULL,
  dek_epoch INTEGER NOT NULL DEFAULT 1,
  wrapped_dek_envelope JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT shared_cipher_envelopes_dek_epoch_positive
    CHECK (dek_epoch >= 1),
  CONSTRAINT shared_cipher_envelopes_recipient_key_nonempty
    CHECK (length(trim(recipient_key_id)) > 0),
  CONSTRAINT shared_cipher_envelopes_owner_neq_recipient
    CHECK (owner_user_id <> recipient_user_id)
);

CREATE INDEX IF NOT EXISTS idx_shared_cipher_envelopes_object_id
  ON public.shared_cipher_envelopes (object_id);

CREATE INDEX IF NOT EXISTS idx_shared_cipher_envelopes_owner_created
  ON public.shared_cipher_envelopes (owner_user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_shared_cipher_envelopes_recipient_created
  ON public.shared_cipher_envelopes (recipient_user_id, created_at DESC);

ALTER TABLE public.shared_cipher_objects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shared_cipher_envelopes ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.pkm_answer_deliveries
  ADD COLUMN IF NOT EXISTS shared_object_id UUID
    REFERENCES public.shared_cipher_objects (object_id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_pkm_answer_deliveries_shared_object_id
  ON public.pkm_answer_deliveries (shared_object_id)
  WHERE shared_object_id IS NOT NULL;

DO $$
BEGIN
  IF to_regprocedure('public.install_account_deletion_write_guards()') IS NOT NULL THEN
    PERFORM public.install_account_deletion_write_guards();
  END IF;
END $$;
