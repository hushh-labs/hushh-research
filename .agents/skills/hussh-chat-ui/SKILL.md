---
name: hussh-chat-ui
description: Use when restyling or building reply cards, embedded markdown tables, callout/details blocks, one-tap action pills, compact sidebars, or unified composer pills in hushh-webapp.
---

# Hussh Chat UI Skill

## Purpose and Trigger

- Primary scope: `hussh-chat-ui`
- Trigger on visual styling updates to reply bubbles, Markdown rendering (tables, code blocks, callouts, blockquotes, collapsible details, sources), follow-up action pills, inline structured cards, the persistent sidebar, or the unified composer pill.
- Avoid overlap with `profile-ui` (Profile typography scale) and `mobile-native` (native plugin bridges).

## Coverage and Ownership

- Role: `spoke`
- Owner family: `frontend`

Owned repo surfaces:

1. `hushh-webapp/components/agent/chat-message-styles.tsx`
2. `hushh-webapp/components/agent/agent-markdown.tsx`
3. `hushh-webapp/components/agent/agent-follow-up-suggestions.tsx`
4. `hushh-webapp/components/local-one/local-sidebar.tsx`
5. `hushh-webapp/components/design-system/chat-ui-demo.tsx`

Non-owned surfaces:

1. `frontend`
2. `mobile-native`
3. `docs-governance`

## Do Use

1. Restyling or adding One chat bubbles, embedded markdown blocks, follow-up action pills, or inline cards.
2. Updating the persistent sidebar rail, bottom-left Profile popover, or inline composer model switcher.
3. Auditing chat UI changes for surface contrast, concentric radii, and Light/Dark parity.

## Do Not Use

1. Native iOS/Android Capacitor plugin work (use `mobile-native`).
2. Page-level Profile typography migrations outside chat (use `profile-ui`).
3. Broad frontend architecture routing (use `frontend`).

## Read First

1. `hushh-webapp/components/agent/chat-message-styles.tsx`
2. `hushh-webapp/components/agent/agent-markdown.tsx`
3. `hushh-webapp/components/agent/agent-follow-up-suggestions.tsx`
4. `hushh-webapp/components/local-one/local-sidebar.tsx`
5. `hushh-webapp/app/globals.css`

## Workflow

1. Inspect the shared token block in `hushh-webapp/app/globals.css` (`--agent-md-table-surface`, `--agent-md-table-header`, `--agent-md-rule`) and the owning component before editing.
2. **Crisp bordered assistant cards:** Keep `ONE_CHAT_MUSE_BUBBLE_CLASSNAME` and `ONE_CHAT_MUSE_CARD_CLASSNAME` on `rounded-[16px]`, a 1px hairline border, and a clean solid card surface (`--app-card-surface-default-solid`). Never use a muddy 6% gray wash.
3. **Uniform tables with concentric geometry:** Keep embedded Markdown tables at `rounded-[10px]` inside `16px` cards with a single uniform neutral header bar (`--agent-md-table-header`), sans-serif uppercase headers (`font-sans`), pure card-surface data rows (`--agent-md-table-surface`), and matching sticky first-column backgrounds. Never add a colored top border or mix cell fills into a checkerboard.
4. **Harmonized nested blocks:** Keep code blocks, callouts, blockquotes, and `<details>` disclosures at concentric `rounded-[10px]` corners with neutral header strips (`--agent-md-table-header`) and clean hairline borders without heavy drop shadows or decorative dots. Keep every padding, margin and gap on the 4px grid, and the blockquote bar at 3px.
5. **One-tap action pills inside the card:** Bold closing follow-up prompts for visual hierarchy, and render inset follow-up suggestions (`AgentFollowUpSuggestions`) inside the bottom of the assistant card (`MuseReplyBlocks` `footer` slot) as crisp `rounded-[10px]` pill buttons (subtle primary accent tint on the first suggestion, clean neutral hairline pills for alternatives), 44px high, or 36px in a wide window with a mouse. Never wrap suggestions in a separate gray box with dashed wireframe rows.
6. **Unified inline structured cards:** Keep proactive and inline chat cards (`AgentCalendarEventCard` and siblings) on `rounded-[14px]` solid bordered cards with an uppercase header strip and `rounded-[8px]` inner rows, never double-nested muted gray boxes.
7. **Persistent compact sidebar and unified single-pill composer:** Keep the sidebar top header minimal with a collapse toggle on the left and a `New` button with a plus in front of it on the right, Phosphor icons beside `One`, `Dashboard`, `Connect`, and `Feed`, a full-width rectangular `Search` input whose `⌘K` hint focuses it, uppercase section labels, compact thread rows whose titles wrap (never cut text with `...`), and a bottom-left Profile popover (`Profile & Settings`, `Tasks`, `Your files`, `Back up`, `Lock`). Keep the composer as **one unified pill** (`min-h-[48px] rounded-3xl`, `variant="pill"` of `ConversationComposer`; Circle Messages keeps the default variant, because its dock already draws the field) containing the borderless `+` button (`size-9`), borderless textarea (16px text on phones), compact inline model pill (`min-h-8`), borderless voice waveform button (`size-9`), and circular send button (`size-9`) all on one vertical centerline (zero detached circles of mismatched heights, zero generic AI sparkle icons or raw emoji).
8. Open `/design-system?view=chat-ui` in a local dev server and verify Light and Dark modes, desktop and mobile viewports, and interactive states before opening a PR.

## Handoff Rules

1. Route broad frontend intake to `frontend`.
2. Route general design-system shell or navigation questions to `frontend-design-system`.
3. Route native bridge or Capacitor layout questions to `mobile-native`.

## Required Checks

```bash
cd hushh-webapp && npx tsc --noEmit
cd hushh-webapp && npm run verify:design-system
```
