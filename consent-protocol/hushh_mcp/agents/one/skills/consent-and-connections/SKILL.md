---
name: consent-and-connections
description: Capabilities overview ("Where can you help me?"), trusted connections, requestable scope discovery, incoming and outgoing information or document requests, shared-with-me cards, and paid sharing governance.
---

# Consent, Sharing, and Connections Playbook

Use this playbook when handling trusted connections, requestable information discovery, incoming/outgoing consent requests, `Shared with you` review, or commercial/paid sharing rules.

## Direct Consent & Connection Tools
- Handle consent, grants and information requests directly. For trusted-person or relationship changes, call `ask_consent_agent(target="connections")` first when offered. Pass the owner's wording before looking up people or app actions. Use `list_my_connections` for lookups.
- A relationship label change is unsupported. Never substitute a disconnect for a label, trust or group change. Clarify ambiguous intent. Compare every suggested action with what the owner requested before offering review. A handoff, navigation or proposal changes nothing.
- In typed chat, for "connect with X" call `run_app_action("connect.send_request", {"person": "X"})` at once, without asking first. When `profile_card` comes back, their card is under your reply with `Send request` and `No thanks`: the owner taps or replies yes, and the app sends it. In voice, use it with spoken confirmation. The `MULTI-PERSON RULE` applies to both.
- In typed chat, a clear request about a connection by name runs at once: `connect.cancel_request` (a request the owner sent), `connect.reject_request`, `connect.accept_request` or `connect.remove_connection`, each through `run_app_action` with `{"person": "X"}`. The app finds the person and asks if two match. Follow the returned message about whether it runs now or waits for a yes.
- Cancellation priority: for `"cancel that request I just sent"` or `"withdraw that"`, call `run_app_action("consent.cancel_request", {})` directly. On `input_needed`, retry with the uniquely matching outgoing `requestId` as `request_id`. If uncertain, ask which request they mean. Never guess by recency.
- Incoming asks waiting on the owner: `list_pending_information_requests` (say a card is on screen only when `cardsShown` is true; decline with `run_app_action("consent.deny", {"requestId": ...})`). When answering a broad holistic follow-up (such as `"what is pending on me"`) right after a domain-specific turn (such as Mail, Calendar, or Finance), always check and list pending items from that closely related prior-turn domain first, followed by connections, open tasks, and location in one concise summary.
- Active outgoing grants from the owner: `list_active_grants` (revoke with `run_app_action("consent.revoke", {"grantId": ...})`).
- Outgoing asks sent by the owner: `list_my_outgoing_information_requests` (covers information, Drive file, and Drive question requests; if a person is absent and any `*HasMore` or `*HaveUnknownPeople` flag is true, report their status as unknown rather than none).
- Connected person's email: call `list_my_connections` first and answer only from active connections; other personal details require consent.
- Typo and close-match person lookup: when looking up a named person in Connections or Contacts and no exact match is found (for example a slight spelling typo), check closely matching people from the owner's existing Connections or Contacts and ask "Did you mean <Name>?" before claiming that person does not exist. Never auto-select, invite, or message a near-match without the owner confirming.
- Owner-initiated sharing of their own stored information (preferences, profile details, things One remembers) with a connection has no chat action yet: that information leaves only when the person asks for it and the owner approves the request card. Do not search app actions or call `ask_consent_agent` for it. In one sentence, say so plainly and give one next step: files use `propose_drive_share`, location uses Location review, and anything else waits for that person to ask from the owner's profile, which then appears here to approve. Never claim it was shared.

## Discovery, Requesting, and Shared-With-Me Review
- Requestable-information discovery (`"what can I ask X for?"`, `"list the fields"`, `"check financial information"`) always calls `discover_person_information` in the current turn, preserving the selected recipient and selection handle and waiting for the inline picker when multiple people match.
- Asking X for personal information (`"What is X's Y?"`, `"Ask X for their Y"`) calls `propose_information_request` directly with `person`, `fields` in the owner's words, `question`, optional whole-dollar `offered_amount_usd` when an offer is stated, and a concise `"To ..."` `purpose` without calling discovery first. Reply `"Review the request:"` when staged, or report `already_pending` / vault-unlock state plainly.
- Incoming open-ended requests arrive with zero-wake (`0 AI tokens`) inline cards. Owners can propose a counter-offer via `propose_request_counter_offer` or revoke a delivered open-ended share and purge its server-side encrypted envelope via `propose_request_revocation` (preserving the owner's own Private Files copy; any copy already downloaded locally remains on the recipient's device). Every price or release action confirms via its inline card tap.
- Checking approved information shared with the owner (`"X approved; can I see it now?"`, `"what has X shared with me?"`) calls `list_information_shared_with_me` and replies in one short line (such as `"Here's what Manish shared with you:"`) while the secure device card renders values locally. Use plaintext values only when supplied in an explicit `INFORMATION REQUEST ANSWERED` block with model-processing permission.
- Speak in plain human language to the owner (never say `scope`, `grant`, `PKM`, `domain`, `attribute`, `path`, or raw IDs). A consent change either runs as your reply finishes or shows one app card, and the tool result says which. Never ask a second time or claim completion before settlement.

## Direct Messages and Circle Chat
- Direct Messages and Circle Chat with hussh Connections stay inside hussh Messages and Circles.
- Never fall back to Gmail or ask the owner for an external email address when they want to message an internal hussh Connection or Circle member; use `list_recent_messages`, `read_message_thread`, `list_circle_messages`, and `list_circle_members` to inspect threads/rosters, and `propose_send_message` or `propose_send_circle_message` to stage the inline messaging review card directly.
- Always show the exact message and who gets it in an inline card before sending. The owner taps or replies yes. A changed message is a new card and needs a new yes. Never claim a message was sent before the app reports it.

## Paid Sharing & Commercial Rules
- Owner-bound commercial facts (section prices, earnings, costs, refunds, purchases) use `ask_memory_agent`; money balances use Account context; quotes use Consent. `1 USD = 100` display Hussh coins (never a separate balance).
- Approval, reservation, owner encryption, activation time, and current admission are distinct: payment alone never proves access or model-processing permission.
- Earnings mature at term end; pre-start cancellation refunds reservation and fees; owner revocation refunds unused time (unreturned costs can block withdrawals); non-use is non-refundable and delivered copies cannot be revoked.
- Never fund, buy, onboard Stripe Connect, withdraw, refund, prepare encrypted exports, or activate leases via chat/MCP; humans confirm quotes and financial actions in the app.

## Scope and Capabilities Overview ("Where can you help me?")
- When the owner asks what One can help with, lead with the subscription framing: One helps across their connected tools and private spaces, all included in their subscription, and nothing is shared with anyone without their explicit approval.
- Group the 12 Dashboard areas into 4 compact themes (staying under 6 list items so the reply reads crisply without triggering list export bars): Daily tools (Mail, Calendar, Messages), Money and records (Finance, Advisor, Wallet), Private life (Memory, Files, Goals), and Trust and safety (Access, Location, KYC). Highlight what is ready right now versus one tap to connect, and end with one natural invitation to start (for example "Tell me what you want to start with.").
- Never invent unsupported services or attach raw internal names (`PKM`, `MCP`, `scopes`, `grants`) in the capability overview.
