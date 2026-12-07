# Pillar 3: Density, Optics & Mobile Native Craft

Distilled from Emil Kowalski (`mobile-native`, `fix-layout-shift`, MIT), Jakub Krehel (`better-layout`, `better-ui`, `better-typography`, MIT), and `pbakaus/impeccable` (`Operate` mode, Apache-2.0).

## 1. Leaner Density & Grouping Ratio

- **Group with space first, tint second, hairlines last.** Remove divider lines wherever whitespace already separates two thoughts.
- **Strict `2x+` spacing ratio:** The gap between separate groups is at least twice the gap inside a group (`6 to 8px` inside a heading + metadata pair; `16 to 20px` between distinct sections inside a card; `16px` between transcript items).
- **Card padding floor:** `18 to 20px` on standard mobile cards (`18px` standard / `20px` feature outer radius); `~42px` total height on slim single-line closed activity receipts (`Declined`, `Not found`, `Access removed`) with an expandable chevron for details. Text never crowds rounded corners.
- **Shared alignment edges:** Every surface picks at most two vertical alignment rails (leading edge + trailing figure/action edge). Visual order matches DOM order (no `order` or `row-reverse` jumps).
- **Progressive disclosure over inline sprawl:** Keep in-chat cards concise (`<= ~280px` tall in steady state). Secondary controls (full negotiation history, file replacement, raw audit details, counter-offer keypad) belong inside a clean native bottom sheet or collapsed disclosure section, never dumped inline above or below the card.

## 2. Optical Geometry

- **Concentric border radii:** When a child container sits evenly inside a padded parent, compute `R_inner = max(8px, R_outer - padding)`. Never put a `20px` radius box inside a `20px` padded card.
- **Optical icon alignment:** Nudge button padding `2px` tighter on the leading-icon side so text reads visually centered. Match icon stroke weight to sibling text weight (`1.5 to 1.8px`).
- **One SVG, recolored by state:** Icons inherit `currentColor` and change color/opacity across states rather than swapping asset files.
- **Image/thumbnail outlines:** Frame real content images or PDF page miniatures with a subtle neutral outline (`oklch(0 0 0 / 0.10)` light, `oklch(1 0 0 / 0.10)` dark) so bright edges never dissolve into the card fill.
- **Forced-colors resilience:** When a card uses a shadow ring for depth (`box-shadow` with no visible border), keep `border: 1px solid transparent` so high-contrast modes still paint an edge.

## 3. Mobile Native Platform Layer (`360px to 430px` iOS/Android)

- **Zero sticky hover states:** Scope hover styling behind `@media (hover: hover)` (Tailwind v4 default for `hover:`). Never let a tap leave a latched hover background on touch screens.
- **Zero iOS input auto-zoom:** Every interactive `<input>`, `<textarea>`, and `<select>` on mobile uses `font-size: 16px` (or visually compact layout without dropping below `16px` inside editable fields on iOS WebKit).
- **Zero tap flash & 300ms delay:** Keep `touch-action: manipulation` and `-webkit-tap-highlight-color: transparent` on interactive elements; reserve text selection for prose and inputs (`user-select: none` on buttons/tabs).
- **Safe scroll containment:** Apply `overscroll-behavior: contain` inside scrollable sheets, drawers, dialogs, and popovers so dragging past the end never rubber-bands the transcript behind.
- **Safe-area & header scroll padding:** Use `dvh` (never `100vh`) for full-height panes, respect `env(safe-area-inset-*)`, and set `scroll-pt-*` + `scroll-pb-*` on every scroll container underneath floating headers/docks so `scrollIntoView()` lands fully unobstructed.
- **Tap-accessible disclosures:** Never rely on hover-only tooltips or hover cards (`Tooltip`, `HoverCard`) to expose essential metadata or citations on mobile; provide tap-to-toggle fallback (`Popover` or inline disclosure).
- **Zero layout shift (`CLS`):** Reserve intrinsic aspect ratios (`aspect-[16/10]`) on live browser frames and document thumbnails, lock height on skeleton placeholders, and avoid inserting unannounced banners above already-visible cards while the user is about to tap.
- **Form semantics:** Every labeled control binds explicit `htmlFor`/`id`, preserves paste (never block paste on OTP/currency/password inputs), and surfaces validation next to the control.

## 4. User-Owned Chat Scroll & Calm Transitions

- **Initial placement without double-pin:** Opening an existing thread positions the viewport at the latest message **once** (no delayed double-pin snap). Fresh or empty threads always start calmly at the top.
- **Send-and-release glide:** When the user sends a prompt, glide that outgoing message once into comfortable view just beneath the floating header (`scroll-pt-*` clearance), then immediately release scroll ownership back to the user.
- **Zero scroll hijacking:** Never yank or lock the viewport downward while streaming assistant tokens, expanding reasoning steps, resolving attachments, or swapping inline A2UI card states.
- **Quiet `Jump to latest` pill:** When the user reads earlier messages and new output streams below the fold, offer a smooth `Jump to latest` pill (compositor `transition-[transform,opacity]`, never permanent `will-change` on `fixed` elements) so returning to live output is always user-initiated.
- **GPU-only micro-transitions (`<= 150ms`):** Use `@starting-style` on `transform`/`opacity` for new card reveals and `grid-template-rows` (`0fr -> 1fr`, `<= 150ms`, reduced-motion safe) for expandable receipt chevrons and disclosures. Never use `transition-all`, never combine separate `transition-transform` + `transition-opacity` classes (use `transition-[transform,opacity]`), and never animate `height`, `max-height`, `width`, `top`, `left`, `margin`, or `padding`.
