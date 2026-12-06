-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- Safe rollback for 477_unified_shared_ciphertext_envelopes.sql.

DROP INDEX IF EXISTS public.idx_pkm_answer_deliveries_shared_object_id;

ALTER TABLE public.pkm_answer_deliveries
  DROP COLUMN IF EXISTS shared_object_id;

DROP TABLE IF EXISTS public.shared_cipher_envelopes;
DROP TABLE IF EXISTS public.shared_cipher_objects;
