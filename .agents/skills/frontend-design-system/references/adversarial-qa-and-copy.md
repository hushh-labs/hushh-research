# Pillar 4: Adversarial QA, Copy Craft & Product Filming

Distilled from Emil Kowalski (`break-ui`, `learn-taste`, MIT), Jakub Krehel (`better-writing`, MIT), and Julien Thibeaut (`filming-software`, `device-frames`, MIT).

## 1. Realistic Worst-Case Data Stress Test (`break-ui`)

Never judge a component only on short happy-path demo fixtures. Before signing off any A2UI primitive or in-chat card, inspect it at `360px` and `390px` (Light and Obsidian Dark, Molten Gold and iOS Blue) against realistic extremes:

| Field | Stress Value | Must Pass |
| --- | --- | --- |
| Currency + coin pair | `1,200 hussh Coins ($12.00)` and `25,000 hussh Coins ($250.00)` | Zero `...` truncation; wraps or stacks cleanly with `tabular-nums`. |
| Filename | `berkshire-hathaway-2025-shareholder-letter.pdf` | Real basename preserved (never `statement.pdf` or `document.pdf`); readable without crashing layout. |
| Person name | `Aleksandra Wisniewska-Kowalczyk` and `Jo` | Neither overflows action row nor leaves orphan separators. |
| Request prompt | 2 to 3 sentence request with dollar symbol and date | Recipient-facing plain English; never raw imperative `"Ask <Name> for..."`. |
| Count boundaries | `0` items, `1` item (`"1 message"`, never `"1 messages"`), `128` items | Accurate singular/plural, teaching empty state (not bare `"Nothing here"`). |
| States | `default`, `pending/busy`, `disabled`, `error`, `settled`, `revoked`, `offline` | Every state styled intentionally; settled cards never show hanging `Thinking...`. |
| Viewport scroll | Card scrolled straight to top under `One · Ready` pill; user scrolls up mid-stream | Zero header overlap; every button remains tappable; zero scroll hijack during streaming or card swaps; smooth `Jump to latest` pill appears calmly. |
| Closed receipts | `Declined`, `Not found`, and `Access removed` settled rows | Renders as a slim `~42px` single-line quiet row with an honest category eyebrow (never `"Shared · Declined"`) and an expandable chevron for details. |

## 2. Plain, Directional Consumer Copy (`better-writing`)

- **Direction matches perspective:**
  - Owner (seller) countering an offer: **`Ask for $12`** or **`Counter $12`** (NEVER `Send $12`, which reads like the owner is paying!).
  - Owner releasing a file: **`Share for $12`** (or `Share` when free).
  - Requester (buyer) countering an offer: **`Offer $12`** or **`Counter $12`**.
  - Requester unlocking a file: **`Pay $12`** or **`Pay $12 to unlock`**.
- **Delete words that do no work:**
  - Use **`No fee`**, not `No fee ($0)`. Use **`Optional offer (USD)`** and **`Price (USD)`**, not redundant `(USD / hussh Coins)` suffix repetition.
  - Use **`Can't find it`**, not `Mark not found ($0)`.
  - Use **`Agreed`** once, never across a heading, badge, subtitle, and round line simultaneously.
  - Omit obvious filler subtitles (`"Nothing is shared until you approve."`) when the explicit approval button (`Share for $12`) makes consent unmistakable.
  - Never repeat card fields, amounts, statuses, or button labels in surrounding assistant prose.
- **Honest closed receipt labels:**
  - Keep category eyebrows and state tokens truthful to what actually occurred (`Declined`, `Not found`, `Access removed`). Never combine contradictory labels such as `"Shared · Declined"` on an unshared request.
- **Zero internal jargon on consumer surfaces:** Never expose `PKM`, `manifest`, `scope`, `source_ref`, `visibility_posture`, `correlation id`, `thread_id`, `Agent turn canceled`, or raw backend exception text. Never use em dashes or en dashes in UI copy.
- **Calm, consistent vocabulary:** One verb per concept across buttons, sheets, and toasts (`Revoke`, `Decline`, `Replace`, `Stop`, `Try again`). Tone stays warm on routine success, neutral in settings, plain and explicit on errors or irreversible actions.

## 3. Turn Every Taste Correction Into a Check (`learn-taste`)

- A sentence inside a long markdown file gets skipped when context is full; an automated check runs on every pull request.
- Every confirmed design correction converts into the strongest feasible guard:
  1. Shared CSS token or primitive prop restriction (best).
  2. Static AST / script ratchet in `hushh-webapp/scripts/design/` (wired into normal PR CI).
  3. Vitest / Playwright computed-layout assertion at `390px` across all 4 theme combinations.

## 4. Product Filming & Device Frames (`filming-software`, `device-frames`)

- **Native hardware geometry:** Render phones at their exact native display aspect ratio (`390x844 @ 2x` Retina = `780x1688`), keep inner screen zoom strictly locked at `1.0x` (zero awkward inner crop/zoom), and separate outer hardware bezel, glass, and screen layers.
- **Continuous clarity:** Avoid black fade cuts or disorienting transitions during dual-device flows; use smooth bounded time-ramps (`<= 1.8x`) only across genuine network waits.
- **Readable film typography:** On `3840x2160` (`4K`) launch masters, size role labels (`44 to 52px`) and chapter lines (`56 to 64px`) so every word reads effortlessly on both phones and laptops.
- **Static dither texture:** Pre-bake subtle grain/dither tiles once as PNG rather than per-frame SVG `feTurbulence` filters to preserve crisp 4K gradients and fast render throughput.
