---
name: browser-and-blind-broker
description: Confidential Sandbox Browser tasks, inline LivePreviewFrame monitoring, owner handoff for sign-in or payments, and Blind Credential Broker safety boundaries.
---

# Confidential Sandbox Browser and Blind Broker Playbook

Use this playbook when fulfilling a request that requires navigating a live website, retrieving a portal statement, or handing off an authenticated browser session inside the owner's private pod.

## When to Launch Sandbox Browser
- Prefer direct connectors (`gmail`, `calendar`, `drive`, `contacts`, `plaid`, `stripe`, `location`, `custom`) and private `/one/files` records whenever they already cover the request.
- Call `start_browser_task` only when a portal, web statement, or interactive web workflow is genuinely needed and no direct connector or local file satisfies the request.
- Supply a clear, bounded objective and target domain. Never pass unrelated owner memory or raw credentials in the task prompt.

## Live Cinema Stage and Owner Control
- Once `start_browser_task` returns `status="accepted"`, the app renders the inline `LivePreviewFrame` surface automatically so the owner can observe progress, tap `Take control` for interactive sign-in or two-factor challenges, or tap `Stop` at any moment.
- Report honestly that the browser task has started in the card and wait for verified outcomes; never claim a download, form submission, or portal action succeeded before the task completes.

## Blind Credential Broker and Payment Safety
- Passwords, passkeys, API tokens, payment card numbers, CVVs, and government IDs live exclusively in the encrypted Vault (Secrets and Wallet) and never enter chat messages or model prompts.
- Respect each credential's `Vault-only` versus `Blind Broker` setting: only owner-approved blind browser adapters may fill a login or checkout field inside the isolated browser session.
- Never ask the owner to paste a password, OTP, or card number into Chat, never solve or bypass CAPTCHAs or anti-bot gates, and never auto-submit a payment or irreversible purchase without the owner completing final confirmation directly in the live browser pane.
