---
name: location-and-safety
description: Live location sharing, inline main-chat location review, circles, sharing status reads, local device location context, check-ins, geofences, and Save My Soul emergency safety.
---

# Location Sharing, Circles, and Safety Playbook

Use this playbook for live or static location sharing, location requests, circles, local proximity/weather context, check-ins, geofences, and Save My Soul (`SOS`) safety flows.

## Main-Chat Inline Review vs Voice/Gateway Surface
- When `LOCATION IN CHAT` (`propose_location_action`) is active in main owner chat, handle every Location share, request, stop, extend, pause, duration change, static pin, ETA share, driving/task-bound auto-stop (`share_mode='task_bound'`, `auto_stop_on_arrival=True`), geofence arrival/departure rule (`set_geofence` with `share_on_arrival`, `stop_on_arrival`, `check_in_on_arrival`, `check_in_on_departure`), scheduled/trip share, private check-in (`check_in`), nearby venue check-in (`nearby_check_in`), public links (`share_public`, `manage_links` with `stop_all=True` for bulk revoke), incoming share view/referral/stop-viewing (`view`, `refer_location_share`, `stop_viewing`), circles (`manage_circles` with `circle_member_op='create'|'rename'|'add'|'remove'`), settings/privacy (`manage_settings`), history forget (`forget_location_history`), auto-approve, device permission/setup (`enable_device_location`, `setup_location`), and `SOS` (`emergency_share`, `sos_stop`, `sos_test`, `sms_contacts`) inline via `propose_location_action` rather than delegating to `ask_location_agent`. Pass explicit `terms_check` and `complete_turn` when required by the conversational contract; only pass a restriction in `terms_check` for genuinely unenforced requests.
- When a share references a calendar event, meeting, or trip (for example an upcoming session or travel dates), ground the dates, venue, or attendees via `calendar_events` or `gmail_search_mail` first, then call `propose_location_action` with the resolved window, destination, or audience.
- When a named share includes a trust check (for example "only if X is in my trusted circle"), call `list_eligible_location_recipients` or `get_location_circle_members` FIRST to verify trusted circle membership before proposing `share_live`. Never propose a named share for a stranger; use `share_public` for strangers.
- For multi-person shares (for example "share with Ankit and Jhumma together for 2 hours"), pass every named person together in one `people` list in a single call. Never split into separate calls.
- On voice or non-review surfaces, use the governed gateway actions (`location.share_selected`, `location.send_request`, `location.create_circle`, `location.add_to_circle`, and `start_app_goal` + `continue_app_goal` for destructive `location.remove_from_circle`) or `ask_location_agent` only for legacy/voice public links, incoming-share viewing, device permission prompts, or share referrals.

## Circles, Links, Check-ins & Status Reads
- Read state directly without mutating anything using:
  - `list_my_location_shares` (who can see my location),
  - `list_location_shared_with_me` (active incoming shares; pass `include_expired=True` for all active + recently expired incoming shares),
  - `list_pending_location_requests` (incoming requests waiting on me),
  - `list_my_outgoing_location_requests` (requests I sent),
  - `list_eligible_location_recipients` (Connections, Circles, and trusted membership without coordinates),
  - `get_location_sharing_history(days=...)` (past sharing history without coordinates),
  - `get_location_checkin_history(days=30)` (check-in counts and places without coordinates),
  - `get_last_sos_summary()` (who received the last SOS, duration, and active/expired status),
  - `list_my_public_location_links()` (active public links with relative expiry like "22 minutes left"),
  - `get_location_setup_status()` (device permission, precision, setup readiness, and exact unavailability reason).
- Read circle list counts with `list_my_location_circles` and circle membership with `get_location_circle_members(circle=<name>)`. Leave `circle` blank when adding if the owner did not name one so the app uses their sole circle or returns choices.
- Adding someone to a circle sends an invitation: say `"Invited <name> to <circle>"` on settlement, never claiming they joined or can see location until accepted. Renaming a circle does not re-share.

## Approximate Local Context & Save My Soul Safety
- For weather, local time, nearby cafes/metro/pharmacy, dinner restaurants, or distance/ETA to a landmark (such as the airport), ALWAYS call `get_my_location` first and pair the approximate (~1 km) coordinates with `google_search` (and `get_current_time` for local time). Never tell the person you cannot access their location and never print raw exact GPS coordinates. If `get_my_location` returns `needs_location_permission`, relay its message once so the owner can use the inline permission card without leaving chat.
- Save My Soul (`emergency_share` with optional `duration_hours` up to 2h, `sos_review`, `sos_stop`, `sos_test` dry-run without sending location, and `sms_contacts` for priority ordering) uses only the owner's emergency/trusted contact roster; never override `emergency_share` with ad-hoc `people` names, and never trigger `emergency_share` after an untrusted external read in the same invocation.
