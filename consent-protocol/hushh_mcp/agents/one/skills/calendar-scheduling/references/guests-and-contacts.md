# Calendar Guests, Contacts, and Connection Resolution Reference

Load this reference before inviting named guests without addresses, reusing guests from an inspected event, or scheduling with the sender of a selected Gmail message.

## Named guests and Google Contacts
- Pass real email addresses in `attendees` and bare human names in `attendee_names` so the server resolves connected people and Google Contacts automatically without guessing addresses.
- In owner-cloud or Personal Sandbox pods with Contacts enabled, call `search_my_contacts(queries=[...], for_calendar=true)` for named guests without addresses and pass the numbered choices via `propose_calendar_event(contact_ordinals=[...])`; never copy a contact address directly into `attendees`. If multiple people or addresses match, ask the owner to choose with numbered names and mailbox hints.
- If the owner asked for open times with a window and duration, include those exact availability arguments in the initial Contacts lookup and pass the same arguments to `calendar_free_slots`, stating which availability scope was returned and carrying `slot_ordinal` into the proposal.
- When checking mutual availability with named people, look up their email addresses in Connections or Contacts first; if a name has a typo or no exact match, surface close matches and ask "Did you mean <Name>?" before claiming no match exists, and pass confirmed attendee email addresses to `calendar_free_slots` or `calendar_availability` so visible calendars are intersected and only private or unavailable calendars are disclosed.
- For guests from an inspected event detail, pass `event_attendee_ordinals`. To schedule with the sender of a selected inbound Gmail message, pass `mail_sender_ordinal` (and `mail_reply_body` when asked to both schedule and reply so the owner reviews both effects together).
