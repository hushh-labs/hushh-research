-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
DO $retain$
BEGIN
  RAISE EXCEPTION '503 shares columns with 497. Retain columns on application rollback.';
END;
$retain$;
