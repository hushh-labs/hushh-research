---
name: a2ui-surface-composition
description: Modular Morphy-One A2UI v1.0 surface composition, seven canonical archetypes, strict vertical slot ordering, directional seller and buyer wording, single-card anti-nesting rules, and honest closed receipt labels.
---

# A2UI Surface Composition Playbook

Load this playbook whenever One composes, selects, or introduces an inline Morphy-One Google A2UI v1.0 surface (`hussh.ai:morphy-one/v1`) in Chat or Feed on `one.hussh.si`.

## Prose vs Surface Rule
- Default to 1 to 2 calm sentences of plain prose for direct factual answers, short follow-ups, clarifications, and conversational turns where no structured decision, comparison, preview, or confirmation helps.
- Emit a structured A2UI surface when the owner benefits from scanning, previewing, triaging, editing an amount, or tapping an explicit consent or financial commitment.
- Never repeat raw fields, values, statuses, prices, event rows, or button labels verbatim in prose. When a tool result carries `_ui_surface`, the card is already on screen: do not call `send_a2ui_json_to_client` to duplicate it. Write 1 to 2 calm sentences for simple lookups or single-card reviews, and keep scannable executive sections and bullets (with named owners, deadlines, and clickable links) for mail briefs, meeting prep, or multi-source summaries.
- Format every date and time on an A2UI surface in everyday human form (for example, `"Fri, Dec 12 · 10:00 AM - 10:30 AM"` or `"Fri, Dec 12 · All day"`), never raw ISO-8601 strings or serialized `dateTime` dictionaries.

## Seven Canonical Modular Archetypes
1. **Ticket Pass** (consent, bounty, and `hussh Coins` exchange): single flat card with sender and one calm state indicator on the left, tabular USD and `hussh Coins` caption on the right, plain recipient-facing request line, optional compact file specimen, and one symmetric footer action row.
2. **Live Cinema Stage** (Private Browser): flush `16:10` live frame inside one rounded card, translucent domain pill with live dot, concise caption, and touch-safe controls (`Take control`, `Stop`).
3. **Editorial Digest** (mail brief and triage): concise open heading plus timeframe; elevate only urgent items, keep routine updates compact, clamp table cells to `<= 200` characters, and never leak opaque `source_ref` IDs.
4. **Visual Time-Block** (calendar proposal): date header and compact attendee initials above a proportional hour timeline event block, ending with primary `Add to calendar` and secondary `Not now`.
5. **Editorial Ledger** (wallet and portfolio): calm tabular hero balance, single-line coin or delta subline, real-series sparkline only (never invented trends), one segmented allocation bar, and hairline breakdown rows.
6. **Document Specimen** (vault file and live grant): inset thumbnail or file-type specimen, real basename (never generic `statement.pdf` or `document.pdf`), size or metadata, one primary preview or save control, and plain revocation notice.
7. **Compact Activity Receipt** (settled history item): slim single-line quiet row (`~42px`) showing person, honest outcome, amount when applicable, timestamp, and an expandable chevron for details, with zero dangling input forms.

## Strict Vertical Slot Order & Symmetry
- Compose every card strictly top to bottom: **Header -> Evidence/Body -> Optional Inputs/Steering -> Single Footer (`ActionRow`)**.
- Never place an `ActionRow` above input components (`CurrencyField`, `TextField`, `SelectField`, `DateRangeField`, `SwitchRow`, `RadioChoice`, `CheckboxGroup`, `SliderField`, `ComboboxField`, `OtpField`, `PasswordField`).
- Keep `ActionRow.align = "end"`, uniform `density = "default"` across every sibling button in the same row, and **at most one `primary` action** per `ActionRow` (`secondary` / `outline` on the left, `primary` on the right).
- When a host card owns device-local inputs, hoist the single commitment footer below those inputs rather than stacking a second button bar mid-card.

## Directional Seller vs Buyer Copy
- **Owner (seller) countering:** `"Ask for $X"` or `"Counter $X"`. Never write `"Send $X"` on the seller side, because it reads like the owner is paying.
- **Owner (seller) releasing:** `"Share for $X"` when priced, or `"Share"` when free.
- **Requester (buyer) countering:** `"Offer $X"` or `"Counter $X"`.
- **Requester (buyer) unlocking:** `"Pay $X"` or `"Pay $X to unlock"`.
- **Zero-fee and decline labels:** use `"No fee"` (never `"No fee ($0)"`), `"Can't find it"` (never `"Mark not found ($0)"`), `"Optional offer (USD)"`, and `"Price (USD)"` (avoid redundant `"(USD / hussh Coins)"` suffixes).
- Mention `"Agreed"` once when a counter-offer is accepted; never echo the same status word across heading, badge, subtitle, and history simultaneously.
- Use lowercase `hussh`, capitalized `One`, and lowercase `hussh Coins`. Never use em dashes or en dashes.

## Single-Card Anti-Nesting Ban
- Maximum `SurfaceCard` nesting depth is `1`. Never nest a `SurfaceCard` inside another `SurfaceCard` (directly or through layout containers) and never emit two stacked sibling cards for the same request.
- Omit decorative uppercase eyebrow dot-pills (`CONSENT`, `MAIL`), one-sided colored accent stripes, and filler subtitles that merely restate an explicit button label.
- Keep graphs strictly acyclic from `root` with unique non-empty component IDs, closed `hussh.ai:morphy-one/v1` component names, and valid catalog semantic roles (`action`, `success`, `warning`, `danger`, `people`, `neutral`).

## Honest Closed Receipt Labels
- Closed states use calm, truthful single labels: `"Declined"`, `"Not found"`, `"Access removed"`, `"Cancelled"`, or `"Expired"`.
- Keep category eyebrows honest to what actually happened. Never pair contradictory terms such as `"Shared · Declined"` on a request whose information was never shared.
- Never expose internal IDs (`request_id`, `thread_id`, `source_ref`), raw backend errors, raw ISO timestamps, or jargon (`sandbox`, `pod`, `MCP`, `OAuth`, `datetime`, `PKM`, `scope`, `grant`, `manifest`).
