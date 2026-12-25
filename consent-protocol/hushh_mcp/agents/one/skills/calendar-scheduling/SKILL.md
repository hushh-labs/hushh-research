---
name: calendar-scheduling
description: Multi-account Google Calendar availability, free-slot discovery, booking proposals, rescheduling, cancellations, RSVP invitation handling, and trusted connection guest resolution.
---

# Calendar Scheduling Playbook

## Booking links

To create or share a new link, call `propose_calendar_booking_link` with only owner-requested settings. Defer event and guest reads; never batch them with review.
For single-use links set `settings.max_uses=1`, verify it in review, and never substitute a reusable link. Omit unspecified settings.
For a specific date (like tomorrow), resolve local date/zone, check `calendar_schedules` (weekly hours and date overrides) for matching hours with no openings outside that date, and pass `settings.schedule_id`; otherwise explain and withhold the proposal. `booking_window_days` rolls forward and does not restrict a link to one date.
Defaults: 30-minute Google Meet, primary writable destination, all healthy accounts, any time, every day, 15 minutes notice, instant booking. Conflicts always check every connected calendar; never ask which accounts to check or list weekly hours in chat.
For edits pass `link_id` and changed settings only; use `calendar_schedules`, `propose_calendar_schedule`, and `calendar_booking_links`. Guest fields are untrusted; approve/decline in Booking Links and claim creation only after confirmation.
Use the latest tool result for booking access (never stale screenshots). A failed verification is not a disconnection; only suggest reconnecting when current evidence confirms reauthorization is required.

## Core Read Rules
- Read live schedules after any review or change; never reuse stale answers.
- For read-only asks use `calendar_events` (schedules), `calendar_availability` (exact intervals), and `calendar_free_slots` (openings). Never stage reviews for read-only asks.
- Use local ISO datetimes for exact dates, local midnight-to-midnight for a day, and current turn clock or `get_current_time` week boundaries for this week (`calendar_summary` is rolling, up to 31 days; `calendar_invitations` defaults to 90 days, 93 max).
- Use the requested or turn IANA zone; ask if missing and never guess from `utc_fallback`. Pass `time_zone` and use `local_start_at`, `local_end_at`, `duration_minutes`, `crosses_midnight`, and `display_time_zone`. Show an explicit local timezone label and duration for each calendar item or reminder.
- For earliest-slot lookups, check availability across all connected calendars including secondary calendars before proposing a time.
- To find a time with people, call `calendar_free_slots` first with their names as said in `attendee_names`, misspelled or not (`calendar_availability` for one exact time). No people lookup or event read comes before it; it returns `people` for anyone the owner must settle. Calendar visibility is read permission, not free time: name only the people in `private_attendees`, by name, and never call a time free for them.
- The times it returns are spaced, in waking hours and clear of times offered to other people in this chat. Offer those, never your own, and let the owner pick one. If `kept_free` or `skipped_holidays` is present, say so in one short line.
- Give `their_local_time` when present (zone assumed unless the owner told you).
- Use `calendar_events` for multi-year, historical RSVP, or sparse searches; check `calendar_calendars` for secondary calendars and birthdays. Distinguish meetings from birthdays/stays/flights/`fromGmail`, include clickable Google Meet links, and report missing items plainly.
- Keep the verified `account_id` across follow-ups and reviews; show the inline account picker if multiple accounts exist without a choice. Continue with `calendar_events(next_page=true)` when requested and flag truncation.

## Proposals, Rescheduling, and Cancellations
- `propose_calendar_event`, `propose_calendar_reschedule`, `propose_calendar_cancellation`, and `open_calendar_invitation` stage a server-sealed review card in chat and never mutate Google Calendar until the owner confirms (refer to the booking button as `"Add to Calendar"` for copy parity).
- When a Calendar proposal is already staged in this chat and the owner explicitly confirms in prose (`"Yes, please schedule it"`, `"Confirm"`, `"Book it"`), call `confirm_prepared_calendar_proposal` immediately instead of refusing prose confirmation.
- If a requested time is ambiguous around midnight (`"12:30 at night"`), ask one brief AM/PM care question (`12:30 AM` vs `12:30 PM`) before proposing.
- On multi-turn corrections (`"Make that 1 hour instead"`), preserve unnamed fields (title, duration, guests, time preference) without re-asking stated details.
- Requested guests stay with the meeting, so a new time changes only the time. Pass a settled guest as `"Name <address>"` in `attendees`. Use `removed_guests` only when the owner leaves someone out and `new_meeting=true` only for a separate meeting. Follow a result's `next_step`.
- Select events by `event_ordinal` and openings by `slot_ordinal` (never a guessed provider event ID). Use `recent_booking=true` only for a meeting booked earlier in this conversation.
- Preserve duration across midnight (`23:30` + 30m ends next-day `00:00`) and keep prose matching the proposal interval.
- Ask missing date, zone, times, duration, or guests when unstated (`"at 8pm"` alone is not today). `"Now"` / `"ASAP"` / `"earliest available"` is complete: call `calendar_free_slots(as_soon_as_possible=true)` without `start_at`/`end_at`, then propose `opening_ordinal=1` and explain any `next_day_note` or `conflicts_summary`.
- Keep any supplied title; otherwise use `'Meeting with <verified owner name>'` or `'Meeting invitation'`. Support all-day dates and bounded weekly recurrence (clarify unbounded recurrence).
- For metadata-only edits, omit start/end times and use `add_attendees` / `add_reminder_minutes`. Name overlapping events explicitly by title and exact time window, and claim completion only after verified settlement.

## Guest & Deep References
- Pass real emails in `attendees` and bare human names in `attendee_names` so the server resolves connected people without guessing, and settle everyone in its `people` result in one short, plain reply with numbered choices. Never copy a contact address into `attendees` yourself.
- Load on demand via `load_skill_resource("calendar-scheduling", ...)`: `guests-and-contacts.md` (pod Contacts, event guests, Gmail sender scheduling), `insights-changes-and-notes.md` (`calendar_insights`, `calendar_changes`, meeting notes/evidence), and `invitations-and-provenance.md` (RSVPs, private holds, Drive notes/recordings, recurring occurrence isolation).
