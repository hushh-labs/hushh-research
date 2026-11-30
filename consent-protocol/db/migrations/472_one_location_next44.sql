-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hushh
--
-- Migration 472: Location subagent next-44 capabilities (LOC-046..LOC-089):
-- 1. SOS contact priority ordering (`sos_priority_user_ids`) on
--    `one_location_account_settings` (LOC-058).
-- 2. Arrival & departure check-in geofence trigger types (`check_in_on_arrival`,
--    `check_in_on_departure`) on `one_location_geofence_rules` (LOC-047, LOC-050, LOC-052).
-- 3. Audit event types (`location_sos_safe_stopped`, `location_sos_tested`) on
--    `one_location_events` (LOC-056, LOC-059).

ALTER TABLE public.one_location_account_settings
  ADD COLUMN IF NOT EXISTS sos_priority_user_ids JSONB NOT NULL DEFAULT '[]'::jsonb;

COMMENT ON COLUMN public.one_location_account_settings.sos_priority_user_ids IS
  'Ordered list of user IDs prioritized first when triggering Save My Soul / Emergency location alerts (LOC-058).';

DO $geofence_check$
DECLARE
  constraint_name TEXT;
BEGIN
  FOR constraint_name IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.one_location_geofence_rules'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%trigger_type%'
  LOOP
    EXECUTE format(
      'ALTER TABLE public.one_location_geofence_rules DROP CONSTRAINT IF EXISTS %I',
      constraint_name
    );
  END LOOP;
END
$geofence_check$;

ALTER TABLE public.one_location_geofence_rules
  DROP CONSTRAINT IF EXISTS one_location_geofence_rules_trigger_type_check;

ALTER TABLE public.one_location_geofence_rules
  ADD CONSTRAINT one_location_geofence_rules_trigger_type_check
  CHECK (
    trigger_type IN (
      'share_on_arrival',
      'stop_on_arrival',
      'check_in_on_arrival',
      'check_in_on_departure'
    )
  ) NOT VALID;

ALTER TABLE public.one_location_geofence_rules
  VALIDATE CONSTRAINT one_location_geofence_rules_trigger_type_check;

ALTER TABLE public.one_location_events
  DROP CONSTRAINT IF EXISTS one_location_events_event_type_check;

ALTER TABLE public.one_location_events
  ADD CONSTRAINT one_location_events_event_type_check CHECK (
    event_type IN (
      'location_recipient_key_registered',
      'location_share_created',
      'location_envelope_updated',
      'location_share_viewed',
      'location_share_revoked',
      'location_share_shortened',
      'location_share_duration_changed',
      'location_share_expired',
      'location_access_request',
      'location_access_approved',
      'location_auto_approve_rule_changed',
      'location_access_denied',
      'location_access_request_withdrawn',
      'location_referral_invite',
      'location_public_invite_created',
      'location_public_invite_revoked',
      'location_public_invite_submitted',
      'location_circle_invite_created',
      'location_circle_invite_claimed',
      'location_circle_invite_revoked',
      'location_one_network_joined',
      'location_circle_code_joined',
      'location_circle_member_invite_accepted',
      'circle_member_added',
      'location_sms_contact_added',
      'location_sms_contact_removed',
      'location_place_rating_saved',
      'location_place_rating_updated',
      'location_place_rating_withdrawn',
      'location_emergency_override',
      'location_sos_safe_stopped',
      'location_sos_tested',
      'location_pause_timed',
      'location_geofence_created',
      'location_geofence_triggered',
      'location_geofence_cancelled',
      'location_peer_blocked',
      'location_peer_unblocked'
    )
  ) NOT VALID;
