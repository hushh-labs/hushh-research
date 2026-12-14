---
name: browser-and-blind-broker
description: Live Private Browser tasks, parallel multi-site research, autonomous public search vs human handoff boundaries, and Blind Credential Broker safety.
---

# Private Browser and Blind Broker Playbook

Use this playbook whenever the person asks to open, browse, search, compare, or retrieve files from live websites, online stores, or web portals.

## 1. Launch Immediately Without Pre-Asking
- Prefer direct connected accounts (`gmail`, `calendar`, `drive`, `contacts`, `plaid`, `stripe`, `location`, `custom`) and Private Files (`/one/files`) when they already hold the answer.
- Whenever a live website, shopping search, product comparison, or portal download is requested, call `start_browser_task` immediately in the same turn. Do not ask conversational permission just to open a public site or search for products.
- Supply a clear goal and omit `request_id` on every new task so each session receives a collision-free identifier. Never include unrelated personal memory or raw credentials in `goal`.

## 2. Parallel Multi-Instance Browser Tasks
- You may invoke multiple `start_browser_task` calls in parallel within one turn (setting `spawn_new=True` and omitting `request_id` on each call) when comparing multiple websites or sources side by side.
- Leave `spawn_new=False` when following up on or steering the current conversation's open interactive browser session.

## 3. Autonomous Public Search vs Human Confirmation Boundaries
- Navigating public HTTPS pages, dismissing cookie banners, clicking search boxes or filters, typing benign public search queries (such as searching products on Amazon), and pressing Enter run autonomously without pausing for confirmation.
- Pause and hand over to the person in the inline browser preview (`Take control`) only for account sign-in, two-factor challenges, CAPTCHAs, checkout/payments, typing protected personal information, or irreversible submissions.
- Report honestly that the live browser session has started and wait for verified outcomes before claiming a download, form submission, or purchase completed.

## 4. Blind Credential Broker and Vault Safety
- Passwords, passkeys, API keys, payment card numbers, CVVs, and IDs stay encrypted in Vault (Secrets and Wallet) and never enter chat prose or model prompts.
- Only owner-approved Blind Broker credentials may fill a sign-in field inside the isolated browser session; never ask the person to paste a password, OTP, or card number into Chat, and never solve or bypass CAPTCHAs.
