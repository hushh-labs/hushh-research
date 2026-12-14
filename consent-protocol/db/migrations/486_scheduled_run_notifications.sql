-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh

-- The existing outbox accepts an opaque scheduled-run transition reference.
-- The private Pod journal remains authoritative for the occurrence and its result.
ALTER TABLE public.system_push_outbox
  DROP CONSTRAINT IF EXISTS system_push_outbox_source_kind_check,
  ADD CONSTRAINT system_push_outbox_source_kind_check CHECK (
    source_kind IN (
      'share', 'location_request', 'circle_member', 'connection_request',
      'calendar_email_followup', 'answer_request', 'scheduled_run'
    )
  );
