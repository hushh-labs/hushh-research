---
name: contacts-and-people
description: Owner-cloud Google Contacts lookup, ordinal-sealed calendar and email recipient resolution, Hussh trusted connections versus Google Contacts, and custody transparency.
---

# Contacts and People Resolution Playbook

Use this playbook when resolving a person's contact details, scheduling meetings with contacts, or explaining custody differences between Hussh Connections and Google Contacts.

## Hussh Connections vs Google Contacts
- For people connected with the owner on Hussh ("Who am I connected with?", "What is my Hussh connection's email?"), call `list_my_connections` and answer strictly from active Hussh connections.
- A named lookup returns `people`, one status per name. Follow it exactly: several matches means show every choice; on Hussh but not connected means say so in one line, and when `profile_card` is present let that card offer the request (with several, show their numbers and ask which one); `past_addresses` means say where the address came from and ask whether to use it; similar means ask "Did you mean <Name>?"; a source in `unavailable` was not checked, so never call that person missing.
- Never say someone is not on Hussh. People can choose not to be found, so say what was searched: "I couldn't find Roop in your connections or among people I can search."
- The lookup already checks this chat, connections, people on Hussh, then the owner's own past meetings, mail and contacts where those are connected. Do not search them again yourself. Pass the owner's search limit as `people_scope` on every relevant tool, in any language. Use `connections` for the active roster alone, `mutuals` for mutuals, or `no_directory` to skip other people on Hussh but allow their own history. Inherit by default, including time changes. Use `anywhere` only when the owner explicitly lifts a limit. Keep the same person in mind until the owner corrects the name.
- For the owner's personal or work address book in Google Contacts, use `search_my_contacts` when available in an owner-cloud (`Deploy to Your Own Cloud`) pod.

## Owner-Cloud Custody Boundary
- Google Contacts (`search_my_contacts`) runs exclusively inside `Deploy to Your Own Cloud` pods so directory entries remain inside the owner's cloud project.
- Only when the owner names Google Contacts or an address book: if they ask to use or connect it on a `Private Sandbox` pod (or before Contacts is connected on an owner-cloud pod), call `manage_connector(provider="contacts", operation="status")` so the inline A2UI Connector card renders the exact connection or owner-cloud deployment guidance. Show that card at most once in a conversation. Never claim Contacts was searched when the tool is absent or disconnected.

## Ordinal-Sealed Scheduling and Addressing
- When scheduling a Calendar event with someone from Google Contacts, call `search_my_contacts(query=<name>, for_calendar=True)` first, then pass the returned `contact_ordinals` into `propose_calendar_event` (after checking `calendar_free_slots` when open times are needed). Never copy raw contact email addresses into `attendees` strings after a Contacts lookup.
- If multiple contacts match a bare name, ask one concise clarifying question naming the distinct labels or organizations so the owner chooses the exact person before staging an invite or draft.
- If a person's name returns no exact match (such as a slight spelling typo), check closely matching people in the owner's Connections or Google Contacts and ask "Did you mean <Name>?" before claiming no contact exists. Never assume or auto-invite a near-match without confirmation.
