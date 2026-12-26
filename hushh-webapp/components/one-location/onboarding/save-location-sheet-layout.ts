/**
 * The measured geometry of the save-a-place surface, kept out of the component
 * so `e2e/save-location-sheet.layout.spec.ts` can compile and measure the REAL
 * class strings in a real browser.
 *
 * A JSDOM test proves the component still renders these classes; it cannot
 * prove what they do, because JSDOM performs no layout. Everything guarded here
 * is invisible to a class assertion.
 */

/**
 * THE WIDTH CONTRACT.
 *
 * Below 640px this surface is a bottom sheet and it spans the viewport. Above
 * it, it is a centred dialog and it does not.
 *
 * It used to carry an unconditional `mx-auto max-w-[420px]`. On a 375–430px
 * phone that is invisible, which is why it survived; between 421px and 639px --
 * a large phone in landscape, a small tablet, a browser window dragged narrow,
 * the split view an iPad runs the app in -- it painted a 420px card centred on
 * a wider screen with a dead grey strip down each side, so a *bottom sheet*
 * read as a rectangular pad floating above the app.
 *
 * Every other bottom sheet in this app already gates its width the other way
 * round: `sm:mx-auto sm:max-w-md` (portfolio-share-sheet, analysis-history-
 * dashboard), `sm:max-w-md` (KaiPreferencesSheet), or no width override at all
 * (profile-avatar-editor, nearby-check-in-sheet, named-circle-flows). Full
 * width below `sm`, constrained above it, is the house pattern; this surface
 * was the one place that inverted it.
 *
 * `max-h` accounts for the on-screen keyboard rather than ignoring it. The old
 * `max-h-[min(92dvh,760px)]` did not: the surface lifted by `--kb-height` and
 * kept its full height, so on a phone the top of the sheet -- the step rail,
 * the back button, the title -- was pushed off the top of the screen the
 * moment a field was focused.
 *
 * 92% of what is LEFT, not 92% of the screen minus the keyboard. The sheet is
 * already pinned above the keyboard by `bottom-[var(--kb-height)]`, so
 * `92dvh - kb` subtracts it a second time. On an iPhone SE with a 300px
 * keyboard that left 222px for a 61px header, a 36px minimum body and a 129px
 * footer -- and the pinned footer was pushed 3px past the bottom of its own
 * sheet, where the surface's `overflow-y-hidden` quietly clipped it. The
 * browser contract in `e2e/save-location-sheet.layout.spec.ts` measures this;
 * it is not a rounding allowance.
 */
export const SHEET_SURFACE_CLASSNAME =
  "w-full max-h-[calc((100dvh-var(--kb-height,0px))*0.92)]";

/**
 * The same surface above 640px, where it is a centred dialog and a constrained
 * width is the right answer.
 *
 * Deliberately carries NO `max-w-*`. The dialog primitive's own base string
 * already sets `sm:max-w-lg` (512px), and tailwind-merge does not treat a
 * PREFIXED `sm:max-w-lg` as conflicting with an unprefixed `max-w-[420px]` --
 * both survive the merge, and above 640px the prefixed one wins on
 * specificity. So the `max-w-[420px]` this surface used to carry was dead in
 * the only lane that renders it, and the dialog has always actually been
 * 512px. Naming a width here that the cascade ignores is worse than naming
 * none: the next person edits the number and nothing moves.
 *
 * The height is capped in `dvh` rather than left to the primitive so a tall
 * desktop window does not stretch the form to the full window.
 */
export const DIALOG_SURFACE_CLASSNAME = "w-full max-h-[min(92dvh,760px)]";

export const SAVE_LOCATION_SURFACE_BORDER_CLASSNAME =
  "border-black/[0.06] dark:border-white/[0.08]";
// The dialog primitive's arbitrary shadow survives class merging.
export const SAVE_LOCATION_SURFACE_SHADOW_CLASSNAME =
  "!shadow-[0_24px_60px_-12px_rgba(16,24,40,0.35),0_8px_20px_-8px_rgba(16,24,40,0.24)] dark:!shadow-[0_24px_60px_-12px_rgba(0,0,0,0.7)]";

// Concentric corner geometry for the focused portrait onboarding sheet (>= 640px):
// R_outer (32px) - inset (16px: 1px border + 15px padding) = R_inner (16px),
// floored at 6px so inner map/cards share the exact center of curvature.
export const COMPACT_ONBOARDING_SHEET_RADIUS_PX = 32;
export const COMPACT_ONBOARDING_SHEET_INSET_PX = 16;
export const COMPACT_ONBOARDING_INNER_RADIUS_PX = Math.max(
  6,
  COMPACT_ONBOARDING_SHEET_RADIUS_PX - COMPACT_ONBOARDING_SHEET_INSET_PX,
);
export const COMPACT_ONBOARDING_SHEET_RADIUS_CLASSNAME = "sm:rounded-[32px]";
export const COMPACT_ONBOARDING_DIALOG_RADIUS_CLASSNAME = "rounded-[32px]";
export const COMPACT_ONBOARDING_INNER_RADIUS_CLASSNAME = "rounded-[16px]";

// Both Location onboarding steps share one focused portrait sheet on tablet/desktop
// (matching Apple-style setup sheets) and expand full-screen on compact phones (<640px).
export const COMPACT_ONBOARDING_DIALOG_SIZE_CLASSNAME =
  "!h-[min(640px,calc(100dvh-48px))] !max-h-[min(640px,calc(100dvh-48px))] sm:!max-w-[min(464px,calc(100vw-48px))]";
export const COMPACT_ONBOARDING_INSETS_CLASSNAME =
  "px-4 pb-[max(env(safe-area-inset-bottom,0px),12px)] pt-[max(var(--app-safe-area-top-effective,0px),8px)] sm:px-[15px] sm:py-[15px]";

/**
 * The width at which this surface stops being a bottom sheet and becomes a
 * centred dialog. The same 640px boundary Tailwind's `sm:` switches on -- one
 * number, so the presentation and the styling can never disagree.
 */
export const SHEET_PRESENTATION_QUERY = "(max-width: 639.98px)";

/* ------------------------------------------------------------------ */
/* Takeover: the same surface, presented as an onboarding STEP.        */
/* ------------------------------------------------------------------ */

/**
 * THE LAYER, during Location onboarding.
 *
 * A bottom sheet leaves the top of the screen showing, which is right when the
 * thing behind it is a screen you are coming back to. During onboarding it is
 * not: QA photographed the pin step with the app's back arrow, avatar and the
 * Now / People / Links strip sitting above it -- "onboarding screen mein yeh
 * nav bar dikhna hi nahi chahiye". Navigation you cannot use yet, over a step
 * you have not finished.
 *
 * The z-values are the second half of the same defect. This surface was pinned
 * at 600/601 against a comment reading "Location onboarding is a full-screen
 * takeover at z-560". The takeover has since moved to `z-[9000]`, and nothing
 * moved these -- so the scrim and the sheet were being painted UNDERNEATH the
 * screen they belong to. They are stated as constants here, next to the number
 * they have to beat, rather than inline in the component where they drifted.
 */
export const TAKEOVER_OVERLAY_Z_CLASSNAME = "z-[9100]";
export const TAKEOVER_SURFACE_Z_CLASSNAME = "z-[9101]";

/**
 * Full height, square, no border: from the top of the screen to just above the
 * keyboard.
 *
 * `top-0` rather than a height, so the primitive's `bottom-[var(--kb-height)]`
 * survives and the surface still lifts above the on-screen keyboard. Setting a
 * `h-dvh` here would subtract the keyboard a second time -- the same mistake
 * the `max-h` comment above documents.
 *
 * This REPLACES `SHEET_SURFACE_CLASSNAME` rather than overriding it, which is
 * why it restates `w-full`. tailwind-merge cannot parse
 * `max-h-[calc((100dvh-var(--kb-height,0px))*0.92)]` -- the nested parentheses
 * defeat its arbitrary-value matcher -- so it files the class as unknown and
 * leaves BOTH it and `max-h-none` on the element, where the winner is decided
 * by stylesheet order. Measured: the cap survived and the surface still
 * stopped 8% short of the top. Choosing one string is the only reliable way
 * to say which geometry applies.
 */
export const SHEET_TAKEOVER_SURFACE_CLASSNAME =
  "w-full top-0 max-h-none rounded-none border-0";

/**
 * The status bar and notch, which a bottom sheet never had to think about
 * because it never reached them. Two values, because the two panes start from
 * different padding: the map/summary pane is padded 20px all round, and the
 * details pane is a fixed frame at `p-0` whose own header supplies the rest.
 */
export const SHEET_TAKEOVER_PLAIN_TOP_CLASSNAME =
  "pt-[calc(env(safe-area-inset-top,0px)+20px)]";
export const SHEET_TAKEOVER_DETAILS_TOP_CLASSNAME =
  "pt-[env(safe-area-inset-top,0px)]";

/**
 * Sheet shell while the details pane is on screen. Turns the surface from "one
 * long scroll box with padding" into a fixed frame whose middle row scrolls.
 *
 * `overflow-y-hidden`, not `overflow-hidden`: tailwind-merge files the two
 * under different keys, so `overflow-hidden` would leave the primitive's
 * `overflow-y-auto` standing and the whole sheet would keep scrolling behind
 * the pinned rows.
 */
export const SHEET_DETAILS_SHELL_CLASSNAME =
  "gap-0 overflow-y-hidden p-0 sm:p-0";

/**
 * The shell for the panes that are NOT the details form -- the map and the
 * summary. They are short enough to be their own scroll box, so they keep the
 * plain padded surface.
 *
 * The bottom padding is the home indicator, INSIDE the sheet. The sheet itself
 * stays flush with the bottom edge of the screen; an outer gap would put a
 * strip of wallpaper under a surface that is supposed to be attached to it.
 */
export const SHEET_PLAIN_SHELL_CLASSNAME =
  "gap-5 overflow-y-auto p-5 pb-[calc(env(safe-area-inset-bottom,0px)+20px)] sm:p-6 sm:pb-6";

/** Pinned top row. `shrink-0` so a long title never steals the body's height. */
export const SHEET_HEADER_CLASSNAME =
  "relative z-10 shrink-0 border-b border-[color:var(--app-separator)] px-3 pb-2.5 pt-2.5";

/** The only scrolling element in the sheet. */
export const SHEET_BODY_CLASSNAME =
  "flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain [-webkit-overflow-scrolling:touch] px-5 pb-5 pt-4";

/**
 * Pinned bottom row. Solid background, not a translucent one -- a translucent
 * pinned bar reads as a patch stuck over the form rather than as the floor of
 * the sheet, and it is what lets the last input show through the button.
 *
 * The home-indicator inset lives in this padding. That is the whole of the
 * safe-area handling for this surface: the sheet reaches the bottom edge, and
 * the last thing you can press sits above the indicator.
 */
export const SHEET_FOOTER_CLASSNAME =
  "relative z-10 flex shrink-0 flex-col gap-2 border-t border-[color:var(--app-separator)] bg-[color:var(--app-card-surface-default-solid)] px-5 pt-3 pb-[calc(env(safe-area-inset-bottom,0px)+12px)]";

/**
 * THE STEP INDICATOR SLOT.
 *
 * One slot, one height, rendered in the pinned-header position by every pane.
 * The rail used to be emitted two different ways -- absent from the summary
 * pane, and at the BOTTOM of the map pane, under the buttons -- so it appeared
 * to move as a person advanced through two steps.
 *
 * 18px is load-bearing: the rail doubles as the iOS grabber and as the sheet's
 * drag surface, and a taller one adds a third stacked header row that the
 * layout spec measures at six widths.
 */
export const SHEET_INDICATOR_SLOT_CLASSNAME =
  "flex h-[18px] shrink-0 items-center justify-center";

/**
 * Reached -- the step you are on, or one already finished. `--app-accent`
 * measures 4.02:1 on the light sheet (#ffffff) and 3.47:1 on the dark one
 * (#2c2c2e).
 */
export const STEP_DOT_REACHED_CLASSNAME = "bg-[color:var(--app-accent)]";

/**
 * Not reached yet.
 *
 * This was `--app-neutral-fill-strong`, a translucent fill meant for large
 * shapes, which composites to #E4E4E6 on the light sheet (1.27:1) and #47474C
 * on the dark one (1.51:1) -- well under the 3:1 WCAG 2.2 SC 1.4.11 asks of a
 * control that carries state. #8E8E93 is the iOS secondary grey and the single
 * value that clears the floor on BOTH surfaces (3.26:1 / 4.27:1).
 */
export const STEP_DOT_UPCOMING_CLASSNAME = "bg-[#8E8E93]";

/** The floor a state-carrying control has to clear against its surface. */
export const STEP_DOT_MIN_CONTRAST = 3;

/**
 * A field label and the badge that says whether it is needed, as one row.
 *
 * Exported for the same reason as the rows above: this is the only place on
 * the sheet where a label shares its line with something else, so it is the
 * only place a narrow phone can push a word off the edge. JSDOM can prove the
 * badge renders; only a browser can prove it still fits beside "House or flat"
 * at 320px.
 */
export const ADDRESS_LABEL_ROW_CLASSNAME = "mb-1 flex items-center gap-1.5";

/** The badge itself. `shrink-0` is what keeps it a pill rather than a sliver. */
export const REQUIRED_BADGE_CLASSNAME =
  "shrink-0 rounded-full bg-[color:var(--app-destructive)]/12 px-1.5 py-px text-[11px] font-semibold uppercase leading-[16px] tracking-[0.02em] text-[color:var(--app-destructive)]";

/**
 * The Optional counterpart, on House or flat and Landmark. A single sentence
 * once said this for the whole group, but a field styled exactly like the
 * required Address box above it reads as required regardless of a caption a
 * screen further up -- people go by the shape of the box, not by a sentence
 * they have already scrolled past. Outlined rather than filled, so it reads as
 * the calmer sibling of the solid Required pill rather than an equally loud
 * claim.
 */
export const OPTIONAL_BADGE_CLASSNAME =
  "shrink-0 rounded-full border border-border/70 px-1.5 py-px text-[11px] font-semibold uppercase leading-[16px] tracking-[0.02em] text-muted-foreground";

/**
 * The map on step one.
 *
 * `dvh`, not `vh`: on mobile Safari `vh` is measured against the tallest
 * viewport, so a `56vh` map is taller than the space actually on screen while
 * the toolbar is showing.
 *
 * Clamped rather than a flat fraction because the failure is at both ends. At
 * `min(56vh,420px)` an iPhone SE gave the map 318 of its 568 points and pushed
 * Confirm and Skip below the fold, on the one screen whose entire job is
 * "look at this, then press Confirm". A 15 Pro Max, meanwhile, does not want
 * every element stretched merely because the space exists -- 34dvh of 932 is
 * 317px, a map, not a wall.
 *
 * `shrink-0` is not decoration. The map sits in a `flex flex-col` pane inside a
 * scrolling sheet, and its only child fills it with `h-full` -- so its
 * min-content height is 0. Without this, a viewport short enough to overflow
 * the pane resolves the overflow by collapsing the map to nothing, and the
 * screen whose entire job is "look at this map" renders a hairline. The
 * browser contract in `e2e/save-location-sheet.layout.spec.ts` measured
 * exactly that before this was added.
 */
export const PICKER_MAP_HEIGHT_CLASSNAME =
  "h-[clamp(160px,34dvh,340px)] shrink-0";

/** Pinned map actions; the modal owns the safe-area inset once. */
export const PICKER_ACTIONS_CLASSNAME =
  "mx-auto flex w-fit max-w-full shrink-0 flex-col items-center gap-2";

export const PICKER_PRIMARY_ACTION_CLASSNAME =
  "press-scale flex h-11 min-h-11 w-fit max-w-full items-center justify-center rounded-full px-5 text-[16px] font-semibold transition-colors disabled:cursor-not-allowed";

export const PICKER_SECONDARY_ACTION_CLASSNAME =
  "h-11 min-h-11 w-fit max-w-full rounded-none px-5 text-[15px] font-medium text-muted-foreground transition-colors hover:text-foreground";

/** Widths the surface has to hold its shape at, smallest phone upward. */
export const SHEET_LAYOUT_WIDTHS = [320, 360, 375, 390, 430, 768] as const;

/**
 * Widths where this surface is a BOTTOM SHEET and must therefore span the
 * viewport. 430 is the iPhone 15 Pro Max; 480, 540 and 639 are the band the
 * old unconditional `max-w-[420px]` turned into a floating pad.
 */
export const SHEET_FULL_BLEED_WIDTHS = [320, 360, 375, 390, 430, 480, 540, 639] as const;
