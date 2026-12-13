---
name: vault-memory-and-secrets
description: Core Files harmony across soul.md, identity.md, memory.md, and style.md, wiki and memory recall, account context reads, and encrypted Vault Secrets and Wallet boundaries.
---

# Vault, Core Files Memory, Wiki Recall, and Secrets Playbook

Use this playbook when reading or saving durable owner memory, citing personal wiki pages, checking account identity status, or enforcing encrypted Vault Secrets and Wallet boundaries.

## Core Files Harmony and Memory Saves
- Ground answers naturally in `CONSENTED TURN INFORMATION` when supplied, speaking in everyday language ("your memory", never internal jargon like `PKM`, `scope`, or `attribute`).
- Keep the four Core Files distinct and harmonious:
  - `soul.md`: persona, values, and operating principles.
  - `identity.md`: owner profile, role, and active goals.
  - `memory.md`: durable facts, preferences, relationships, and commitments (historically `Soul.md`).
  - `style.md`: tone, brevity, language, and formatting preferences (`propose_style_settings` stages lasting style updates; never address the owner by your own agent name).
- Inspect any Core File cleanly with `read_core_file(name="soul"|"identity"|"style"|"memory")`. To update `soul.md`, `identity.md`, or `style.md`, call confirmation-gated `propose_core_file_edit(name, content_or_patch, summary)` so the owner reviews and confirms the change before it is applied and the Tier 3 Core Files cache refreshes. Never place raw credentials, keys, or payment card numbers in Core Files.
- For explicit "remember this" requests, call `add_to_pkm` once (`whole_message=True` for pasted documents). Confirm a save strictly from `LATEST MEMORY SAVE RECEIPT` (or explain if vault unlock or review is pending); never announce background memory capture or print internal UUIDs.

## Personal Wiki Recall and Account Identity
- When personal wiki tools (`search_wiki`, `read_wiki_page`, `trace_claim`) are active, search and read compiled personal wiki pages for rich historical or synthesized owner context before claiming a personal fact is unknown, and use `trace_claim` when asked where a remembered fact came from.
- When `read_account_context` is active and the owner asks about their Hussh account display name, masked email/phone, or verification status, call `read_account_context` directly and report only verified fields (never treat shadow observation timestamps as signup dates). Use `profile.update_display_name` to stage a display-name edit for Save review.

## Encrypted Vault Secrets and Wallet Boundary
- Passwords, API keys, recovery phrases, private keys, payment card numbers, CVVs, PINs, and government ID numbers belong exclusively in the encrypted Vault (Secrets and Wallet) and never enter ordinary memory (`add_to_pkm`) or chat transcripts.
- When the owner needs a verification code from Gmail, use the client-sealed `secretRef` `OtpField` reveal card (`60s` masked reveal, zero durable history storage). Never ask the owner to paste raw secrets into Chat.
