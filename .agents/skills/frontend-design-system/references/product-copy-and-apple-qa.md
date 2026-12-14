# Product Copy Discipline, Layout Clarity, and Apple Zero-Drift QA

Distilled into canonical `.agents/` craft from the retired `skillsagentic/` product and Apple visual QA bundles. Complements `adversarial-qa-and-copy.md` and `visual-taste-benchmark.md`.

## 1. Plain Product Copy and the Four-Word Default

Say less so the next action is obvious within three seconds for everyday users from ages 10 to 80 across the United States and India.

- **Four-word default:** Aim for 1 to 4 words on titles, headings, tabs, buttons, badges, chips, and short status lines. Expand only when safety, consent, privacy, financial accuracy, legal clarity, or accessibility requires more detail.
- **Everyday English, sentence case:** Use common words and sentence case. Never use difficult synonyms merely to sound premium, never use vague marketing buzzwords (`seamless`, `empower`, `unlock`, `revolutionize`), and avoid exclamation marks and slang in core flows.
- **No implementation leakage:** Never expose backend, API, database, token, cache, plugin, manifest, schema, or raw exception terminology on consumer surfaces.
- **No redundant filler:**
  - Never repeat the title's meaning in the body paragraph.
  - Never add `successfully` when the completed state already proves success.
  - Avoid `OK`, `Yes`, and `No` when a specific action verb (`Save`, `Revoke`, `Delete`, `Keep`) is clearer.
  - Never write `click` on interfaces that also run on touch devices; name the action instead.
  - Reserve `please` for sensitive requests rather than every button or prompt.

## 2. Mode and Scope Discipline

- **The brief wins:** Honor pinned aesthetics, palettes, materials, and explicit scope even when they break generic heuristics.
- **Refinement preserves; redesign replaces:** When refining an existing surface, preserve incumbent identity, layout geometry, copy, and behavior outside the requested scope.
- **Match the interface mode:**
  - **Operate** (app UI, dashboards, settings, editors): prioritize scanability, predictability, and native interaction speed.
  - **Persuade** (landing, pricing, marketing): prioritize clear narrative hierarchy and real imagery.
  - **Read** (docs, guides, changelogs): prioritize comprehension and quiet typography.
  - **Experience** (portfolios, showcases): let the artifact lead from the first viewport.

## 3. Pinned Header and Scroll-Inset Safety

- Tie persistent header height and scroll content inset to a single shared token so content never starts hidden beneath a sticky or fixed header.
- Keep the first interactive card, form field, and focused input fully visible when scrolling or when the software keyboard opens.
- Prefer platform-native scroll/safe-area patterns (sticky headers with shared `scroll-pt-*` on web; `safeAreaInset` / `NavigationStack` on iOS; `Scaffold` content padding on Android) rather than arbitrary fixed overlays.

## 4. Apple Zero-Drift Semantic Color and Icon QA Gate

When applying a semantic color or icon pass, treat existing layout, spacing, typography, copy, navigation, and behavior as an immutable structural baseline and verify all 7 gates before passing:

1. **Structural zero-drift:** Card/row dimensions, visible content order, viewport fit, and bottom/floating control coordinates remain unchanged (geometry movement greater than `1px` fails).
2. **Semantic color correctness (state beats category):**
   - Primary action, navigation, create, share, location: action blue (preserve established brand/action accent; do not introduce a competing blue).
   - Active, enabled, completed, verified: system green.
   - Emergency, destructive, delete, revoke, stop: system red.
   - Pending, review, warning, expiring soon: system orange.
   - Circles, trusted people, private groups: indigo.
   - Settings, empty, zero count, disabled, off, secondary utility: neutral gray.
   - **Critical rule:** State overrides category. A zero-count active indicator stays neutral gray, not green. A non-destructive off state is neutral gray, never red.
3. **Toggle correctness:** Switch `on` track is system green, `off` track is neutral gray, disabled uses existing disabled treatment, and dimensions/animation stay unchanged. Never color a toggle red or orange based on label meaning.
4. **Neutral dominance and color budget:** Keep pages, cards, and list rows predominantly neutral; concentrate saturated color in icons, soft icon tiles (`12 to 16%` tint), switches, primary CTAs, and compact status indicators. At most one strong accent family per compact row/card; no decorative gradients, glows, or rainbow lists.
5. **Icon coherence:** One icon family per surface, consistent optical size and stroke weight, neutral chevrons/separators/utility glyphs, zero emoji shortcuts, and deterministic stable avatar hues keyed by person ID.
6. **Centralized tokens:** All semantic hues come from central design tokens with light and dark pairs; zero scattered raw hex literals in feature components.
7. **Accessibility and state coverage:** Verify default, active, empty, pending, error, disabled, and dark/light contrast states rather than only the default happy-path render.
