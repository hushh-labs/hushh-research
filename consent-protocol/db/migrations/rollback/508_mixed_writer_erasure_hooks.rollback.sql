-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- Drain writers and verify cleanup coverage before removing this bridge.
-- Never drop the provider journal, its other guards, or owner data here.
DROP TRIGGER IF EXISTS erase_mixed_writer_owner_rows ON public.account_deletion_tombstones;
DROP FUNCTION IF EXISTS public.erase_mixed_writer_owner_rows();
