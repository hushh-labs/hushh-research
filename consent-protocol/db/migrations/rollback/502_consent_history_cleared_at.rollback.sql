-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- The mark is the owner's own choice and older readers ignore this nullable
-- column, so keep it through a code rollback and let a forward deploy resume it
-- (as 346_one_location_recipient_feed_clear does).
SELECT 1;
