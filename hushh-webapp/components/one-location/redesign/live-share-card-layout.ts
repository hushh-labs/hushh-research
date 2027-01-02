/**
 * Layout-critical class strings for the live share status card.
 *
 * Split out of the component for one reason: the Playwright layout contract
 * imports these directly and measures what they do in a real browser. The e2e
 * tsconfig carries no path aliases, so this module deliberately imports
 * nothing — keep it that way, or the contract stops compiling.
 *
 * A JSDOM test can prove the card renders these classes. Only a browser can
 * prove they keep a 34px countdown, a person's full name, and a 44px Stop
 * control inside a 320px phone without clipping any of them.
 */

/** Card body. `overflow-hidden` clips the progress fill to the rounded corner. */
export const LIVE_SHARE_CARD_CLASSNAME =
  "min-w-0 !overflow-hidden !rounded-[18px] !border-0 bg-[color:var(--app-primary-surface)] p-4 !shadow-none";

/**
 * Badge on the left, the one action on the right, sharing a centreline — the
 * small badge top-aligned against a 44px button reads as a misalignment.
 */
export const LIVE_SHARE_HEADER_CLASSNAME =
  "flex items-center justify-between gap-3";

/**
 * 44px, the comfortable touch target — this is the control that stops sharing,
 * so it is not allowed to be the 36px the denser list rows use.
 */
export const LIVE_SHARE_ACTION_CLASSNAME =
  "shrink-0 rounded-full px-4 text-[14px] font-semibold leading-5";

/**
 * A name is unbounded. It wraps rather than truncating: "Sharing with Priyan…"
 * hides the one fact the card exists to state.
 */
export const LIVE_SHARE_TITLE_CLASSNAME =
  "text-[17px] font-semibold leading-[22px] text-foreground [overflow-wrap:anywhere]";

/** Compact metadata row: the timer is information, not the whole screen. */
export const LIVE_SHARE_CLOCK_ROW_CLASSNAME =
  "mt-0.5 flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-[13px] leading-[18px] text-[color:var(--app-secondary-label)]";

/** `tabular-nums` keeps the width fixed as the digits change, so it cannot jitter. */
export const LIVE_SHARE_CLOCK_CLASSNAME =
  "font-medium text-[color:var(--app-primary-label)] tabular-nums";

export const LIVE_SHARE_PROGRESS_TRACK_CLASSNAME =
  "mt-3 h-1 w-full overflow-hidden rounded-full bg-black/[0.07] dark:bg-white/[0.12]";

export const LIVE_SHARE_PROGRESS_FILL_CLASSNAME =
  "h-full rounded-full bg-emerald-500 transition-transform duration-500 ease-linear";

export const LIVE_SHARE_FOOTER_CLASSNAME = "min-w-0 [overflow-wrap:anywhere]";

/**
 * Paired actions match the widest button in the row at >=360px via equal-width
 * inline-grid columns, and stack full-width on narrower phones so every button
 * keeps its full touch target without overflowing.
 */
export const LIVE_SHARE_FOOTER_ROW_CLASSNAME =
  "mt-4 grid w-full grid-cols-1 gap-2.5 min-[360px]:inline-grid min-[360px]:w-auto min-[360px]:max-w-full min-[360px]:grid-flow-col min-[360px]:auto-cols-fr sm:gap-3";

/** Primary CTA fills its grid track so sibling buttons match the widest width. */
export const LIVE_SHARE_PRIMARY_ACTION_CLASSNAME =
  "w-full rounded-full bg-[color:var(--app-accent)] px-4 font-[family-name:var(--font-app-body)] text-[14px] font-semibold leading-5 tracking-[-0.01em] text-[color:var(--app-accent-fg)] transition-[background-color,transform] hover:bg-[color:var(--app-accent)]/90 sm:px-5";

/** Secondary CTA fills its matched grid track without competing visually. */
export const LIVE_SHARE_SECONDARY_ACTION_CLASSNAME =
  "w-full justify-center bg-[color:var(--app-neutral-fill)] hover:bg-[color:var(--app-neutral-fill-strong)] max-sm:px-2.5";
