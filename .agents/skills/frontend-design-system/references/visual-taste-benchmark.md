# hussh One Visual Taste Benchmark & Quiet Precision Index

`hussh One` follows **one** cohesive visual language across web, hybrid iOS/Android, and `hussh.ai:morphy-one/v1` generative A2UI surfaces: **Quiet Precision**. Do not mix competing style metrics across external skills.

## The Five Canonical Pillars

1. **Foundation & Tokens:** [quiet-precision-foundation.md](./quiet-precision-foundation.md) (`Google Sans Flex` variable font, `400 / 500 / 600` ladder, `11.5px` floor, `tabular-nums`, `{Light #f7f6f3 / #ffffff, Obsidian Dark #0e0e10 / #161619} x {Molten Gold, iOS Blue}`, single flat elevated surface layer, unified `rounded-full` pill buttons).
2. **A2UI Representation Archetypes:** [a2ui-representation-archetypes.md](./a2ui-representation-archetypes.md) (Ticket Pass, Live Cinema Stage, Editorial Mail Digest, Visual Calendar Time-Block, Editorial Wallet Ledger, Document Specimen, Compact Activity Receipt, reactive `@path` bindings, programmatic `validate_surface_message` enforcement against `morphy-one.v1.catalog.json`).
3. **Density, Optics & Mobile Native Craft:** [density-optics-mobile-craft.md](./density-optics-mobile-craft.md) (`8px` intra-group / `18 to 20px` inter-group `2x+` rhythm, concentric radii, `16px` non-zooming mobile inputs, `overscroll-behavior: contain`, `scroll-pt-*`, tap-accessible disclosures, user-owned chat scroll, `<= 150ms` `@starting-style` and `grid-template-rows` transitions).
4. **Adversarial QA, Copy Craft & Filming:** [adversarial-qa-and-copy.md](./adversarial-qa-and-copy.md) (`break-ui` worst-case data checks, directional seller-vs-buyer copy, `learn-taste` check-over-sentence ratchets, native `1.0x` device-frame filming).
5. **Motion & GPU Performance:** [render-performance-kernel.md](./render-performance-kernel.md) (`transform`/`opacity` only, WAAPI compositor springs, flat press + GPU `MaterialRipple`, `0ms` Frame-1 feedback, `--z-*` ladder).

## Resolved Legacy Contradictions

- **Buttons are unified `rounded-full` pills** (`hushh-webapp/lib/ui/button-variants.ts`): `xs`/`row` `28px`, `compact`/`sm` `32px` (`36px` coarse), `default`/`standard` `36px` (`40px` coarse), `prominent`/`lg` `40px` (`44px` coarse). Earlier references to `rounded-[8..11px]` rectangular buttons are retired.
- **Press feedback is flat opacity + GPU ripple** (guarded by `press-ripple.contract.test.tsx`); do not add press-scale bounce (`scale(0.97)`) on core `<Button>`.
- **Edge dissolve** fades scrolled content into the page color at both edges, with no tint, ending 40px past the bars. Every bar control sits on its own pill surface with a hairline border. It is shared by every screen and measured to the `One · Ready` pill on Agent Chat, plus `scroll-pt-*` on transcript scrollers so interactive cards never hide under the header.
- **Casing is natural sentence case** everywhere, including table headers and metric labels.

## Six Non-Negotiable Quiet Precision Laws

1. **Core symmetry:** Uniform `density` (`"default"`), matched button heights and pill radii, 50/50 `grid-cols-2` paired footers (`secondary` / `outline` left, `primary` right), uniform `ActionRow.align = "end"`, max 1 `primary` action.
2. **Top-to-bottom reading order:** `Header -> Evidence/Body -> Optional Inputs/Steering -> Single Commitment Footer (ActionRow)`. Premature `ActionRow` above inputs is banned.
3. **Hybrid host-wrapper slot contract:** One shared flat card shell (`18px` standard / `20px` feature), zero nested cards (`SurfaceCard` nesting depth `<= 1`), zero `!important` strip hacks where composable slots apply, footer actions hoisted below device-local inputs.
4. **Slim single-line closed receipts:** Inline `~42px` quiet rows for closed states (`Declined`, `Not found`, `Access removed`), honest category eyebrows (never `"Shared · Declined"`), expandable chevron for details.
5. **User-owned chat scroll:** Existing chats open at latest once (no double-pin); fresh chats start at top; sending glides prompt once below header then releases control; zero scroll hijacking during streaming or card swaps; smooth `Jump to latest` pill; GPU-only `@starting-style` / `grid-template-rows` transitions (`<= 150ms`).
6. **Agent-native modular A2UI selection:** Plain 1 to 2 sentence prose when no structured decision or comparison helps; lazy `OneSkillToolset` skill disclosure (`a2ui-surface-composition`); programmatic fail-closed catalog enforcement in `validate_surface_message` (no false external JSON Schema draft claims).

## Explicit Anti-Slop Rejection List

Inspect changes on `/design-system` across `{Light, Obsidian Dark} x {Molten Gold, iOS Blue} x {390px, 1440px}` and reject any diff containing:

1. Nested framed cards (`Card` inside `Card`, bordered `SettingsGroup` inside `SurfaceCard`, or double-stacked cards for one request).
2. Uppercase eyebrow dot-pills (`• CONSENT`) above headings or one-sided colored border stripes (`border-t-[1.5px]`).
3. Multi-color rainbow category gradient washes on generic cards (state beats category via `SEMANTIC_ROLE_CLASSES`).
4. Silent `...` ellipsis truncation on currency amounts, coin counts, filenames, dates, or action labels at `390px`.
5. Inverted directional verbs (`Send $12` on seller counter-offers) or developer jargon (`($0)`, `PKM`, `source_ref`, `Agent turn canceled`).
6. Hardcoded dark wells (`#0A0A0C`), banned milky grays (`#1c1c1e`, `#2c2c2e`), or raw `rgb()`/`rgba()` accent leaks breaking Molten Gold.
7. Rectangular `rounded-md` `28px` buttons or raw unstyled `<button>`/`<input>` elements inside chat cards.
8. Inline chat flooding with raw shared tables instead of a compact summary archetype plus progressive disclosure (`Sheet`/`Dialog`), or surrounding prose repeating fields already inside a card.
9. Premature `ActionRow` placed above inputs, asymmetric button densities, `!important` inner-card strip hacks where composable slots apply, contradictory closed receipt labels (`"Shared · Declined"`), or scroll hijacking during streaming and card swaps.
10. Frozen async `<Switch>` toggles (`disabled={saving}`, spinner unmounts, or `"Saving..."` loading toasts on routine preferences), non-concentric menu or row action radii (`R_inner > R_outer - inset`, asymmetric menu viewport padding, or `...` pills overhanging row highlights), split row highlights leaving trailing `...` buttons outside the active pill (`hussh One · Main chat`), or consecutive duplicate status strings (`Coming soon` above `... is coming soon`, `Browser task completed.` above `Browser · Completed` and `Browser task complete.`).
11. Unsynchronized multi-bucket theme or accent transitions (`html, body { transition: background-color, color }` fighting `0ms` card/gradient snaps and `120ms..250ms` button transitions), raw `setTheme(...)` calls bypassing `commitThemeTransition` / `commitPaletteTransition` (spring-engine motion token single-flight compositor crossfade with `mix-blend-mode: normal` and `::view-transition { pointer-events: none }`), raw OS `<select>` menus instead of the concentric searchable Morphy dropdown combobox (`>= 5` options searchable with desktop auto-focus and mobile tap-to-type), generic AI `Sparkle` chrome icons, or un-dogfooded frontend edits shipped without live Light/Dark and mobile/desktop browser verification.
