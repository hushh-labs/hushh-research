-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh

DO $$ BEGIN
  LOCK TABLE public.system_push_outbox IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM public.system_push_outbox WHERE source_kind = 'scheduled_run') THEN
    RAISE EXCEPTION 'Retain the scheduled-run outbox constraint until its existing receipts expire.';
  END IF;
  ALTER TABLE public.system_push_outbox
    DROP CONSTRAINT IF EXISTS system_push_outbox_source_kind_check,
    ADD CONSTRAINT system_push_outbox_source_kind_check CHECK (
      source_kind IN (
        'share', 'location_request', 'circle_member', 'connection_request',
        'calendar_email_followup', 'answer_request'
      )
    );
END $$;
