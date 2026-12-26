-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hushh
-- A short first-party booking link (/b/<code>) finds its owner from the link id alone.
-- Link ids are random and already unique per owner; this makes them unique across owners
-- and lets the guest page resolve a code with one index lookup instead of a table scan.
CREATE UNIQUE INDEX IF NOT EXISTS calendar_booking_link_code
    ON calendar_booking_records (record_id) WHERE kind = 'link';
