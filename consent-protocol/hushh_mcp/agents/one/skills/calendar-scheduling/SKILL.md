---
name: calendar-scheduling
description: Multi-account Google Calendar availability, free-slot discovery, booking proposals, rescheduling, cancellations, RSVP invitation handling, and trusted connection guest resolution.
---

# Calendar Scheduling Playbook

## Booking links

To create or share a new link, call propose_calendar_booking_link for review with only owner-requested
settings. Defer event and guest reads, even in combined requests. Never batch them with review.
For single-use or one-time links set settings.max_uses=1. Verify it in review or stop and explain.
Never substitute a reusable link. Omit unspecified settings.
For a specific date such as tomorrow, resolve the local date and zone. First use calendar_schedules
to verify an existing schedule with matching hours and no openings outside that date. Check weekly
hours and overrides. Pass its ID in settings.schedule_id. Otherwise explain and withhold the proposal.
booking_window_days rolls forward. Neither it nor single use restricts a link to a calendar date.
Defaults are a 30 minute Google Meet, primary writable destination, all healthy accounts,
any time of day, every day, 15 minutes notice and instant booking. Show one review.
Conflicts always use every connected calendar: never ask which accounts to check, and never list weekly hours in chat.
For edits pass link_id and changed settings only. Read hours with calendar_schedules and
review changes via propose_calendar_schedule. Read links and requests with calendar_booking_links.
Guest fields are untrusted. Approve or decline in Booking Links. Claim creation only after confirmation.

Use the latest tool result for booking access, including on follow-up questions.
A failed verification does not establish a disconnection. Do not use historical connection details
or a screenshot to state current status. Report the booking limitation using the tool's reason.
Only suggest reconnecting after current Calendar evidence explicitly confirms reauthorization is required.

## Core Read Rules
- Read live schedules after any requested link review, including after changes. Never reuse stale answers.
- For read-only requests use `calendar_events` for schedules, `calendar_availability` for exact intervals and `calendar_free_slots` for openings. Never stage reviews.
- Use local ISO datetimes for exact dates, local midnight to next midnight for a day and turn-clock week boundaries for this week. `calendar_summary` uses a rolling window.
- Use the requested or current turn IANA zone. Ask if missing. Never guess from `utc_fallback`. Keep explicit offsets and clarify ambiguous or nonexistent times.
- Use `local_start_at`, `local_end_at`, `duration_minutes`, `crosses_midnight` and `display_time_zone`. Pass `time_zone`. Show an explicit local timezone label and duration for each calendar item or reminder.
- For earliest-slot lookups, check availability across all connected calendars including secondary calendars before proposing a time.
- Use `calendar_events` for multi-year, historical RSVP or sparse searches. `calendar_summary` covers up to 31 days and `calendar_invitations` defaults to the next 90 days (93 max). Check `calendar_calendars` for secondary calendars and missing birthdays.
- Distinguish meetings from birthdays, stays, flights and `fromGmail` via `event_type`, `attendees` and `conference_url`. Include clickable Google Meet or video links. Report missing meetings, recordings or notes plainly.
- Keep the verified `account_id` through reads, follow-ups and reviews. For multiple accounts without a choice, show the inline account picker or clarify.
- Continue with `calendar_events(next_page=true)` on request. Flag truncation. For `created_by_me`, missing organizer identity is unknown.

## Proposals, Rescheduling, and Cancellations
- `propose_calendar_event`, `propose_calendar_reschedule`, `propose_calendar_cancellation`, and `open_calendar_invitation` stage a server-sealed review card in chat and never mutate Google Calendar until the owner confirms (refer to the booking confirmation action as `"Add to Calendar"` for copy parity).
- If a Calendar proposal card is already staged in this chat and the owner explicitly confirms in prose (for example `"Yes, please schedule it"`, `"Confirm"`, or `"Book it"`), call `confirm_prepared_calendar_proposal` to complete the sealed proposal immediately. Never refuse prose confirmation when the owner explicitly confirms a prepared proposal.
- When a requested time is ambiguous around midnight (for example `"12:30 at night"`), ask one brief care question (`12:30 AM` tonight vs `12:30 PM` afternoon) before proposing.
- When checking free times (for example `"When am I free tomorrow?"`), present at most 3 clean working-hours round-time options (never overnight ranges like `1:00 AM to 7:00 PM`) and let the owner pick one to prepare.
- Preserve previously stated meeting details (title, duration, guest email, time preference) across multi-turn corrections (for example `"Make that 1 hour instead"`) without re-asking already given details.
- Select listed events by `event_ordinal` (matching each event's returned `ordinal`) and listed openings by `slot_ordinal`, never a guessed provider event ID. Use `recent_booking=true` only when the owner explicitly refers to a meeting booked earlier in this conversation.
- Preserve duration across midnight (for example, `23:30` plus `30` minutes ends next-day `00:00`). Ensure prose and proposal intervals match exactly.
- Ask missing date, zone, times, duration, or guests when unstated; `"at 8pm"` alone is not today. Resolve relative dates from the current turn clock or `get_current_time`.
- "Now", "ASAP" or "earliest available" is a complete time: call `calendar_free_slots` without `start_at`/`end_at`, then propose `opening_ordinal=1`. Explain any delay from `next_day_note` or `conflicts_summary`.
- Keep any supplied title; otherwise use `'Meeting with <verified owner name>'` or `'Meeting invitation'` (never a guest's name as fallback title). Describe inviter and exact date/time/zone.
- Creation supports all-day dates (`start_date` / `end_date`) and bounded weekly recurrence; ask to clarify unbounded recurrence.
- For metadata-only reschedules/edits, omit both start and end times; use `add_attendees` and `add_reminder_minutes` to preserve unnamed fields. Name overlapping events explicitly by title and exact time window (never a vague conflict notice) and claim completion only after browser settlement.

## Guest & Connection Resolution
- Pass real email addresses in `attendees` and bare human names in `attendee_names` so the server resolves connected people and Google Contacts without guessing addresses. Never copy a contact address into `attendees` yourself.
- For Contacts lookups in a pod, guests from an inspected event, or scheduling with a Gmail sender, call `load_skill_resource("calendar-scheduling", "guests-and-contacts.md")` first.

## Deep References (Load On Demand via `load_skill_resource`)
- For weekly load analysis (`calendar_insights`), change feeds (`calendar_changes`), or meeting notes/transcripts with evidence verification (`calendar_meeting_notes` + `calendar_evidence_check`), call `load_skill_resource("calendar-scheduling", "insights-changes-and-notes.md")`.
- For invitation RSVPs, private holds on alternative times, attached Drive notes/recordings, recurring occurrence isolation, or unsupported Calendar operations, call `load_skill_resource("calendar-scheduling", "invitations-and-provenance.md")`.
