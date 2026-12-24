-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- Legacy writers can omit these columns until the separate strict 497 cutover.
ALTER TABLE public.gmail_personal_information_request_preferences
  ADD COLUMN IF NOT EXISTS monitor_mail_generation UUID,
  ADD COLUMN IF NOT EXISTS monitor_subject_sha256 TEXT;
ALTER TABLE public.gmail_personal_information_requests
  ADD COLUMN IF NOT EXISTS monitor_retired BOOLEAN NOT NULL DEFAULT FALSE;
