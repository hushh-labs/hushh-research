/**
 * Responsive geometry for the short action groups in One Location.
 *
 * These values are shared with the browser layout contract so the test
 * measures the exact classes rendered by the product.
 */

/** Keeps the public-link controls spanning cleanly across the card's content width. */
export const PUBLIC_LINK_CONTROLS_CLASSNAME =
  "w-full border-t border-[color:var(--app-separator)]";

/** Aligns the create-link form with the row's 16px gutter. */
export const PUBLIC_LINK_CREATE_FORM_CLASSNAME =
  "flex w-full max-w-[420px] flex-col items-stretch gap-4 px-4 pb-4 pt-1";

export const PUBLIC_LINK_DURATION_GROUP_CLASSNAME = "w-full max-w-[11rem]";

export const PUBLIC_LINK_SELECT_CLASSNAME = "h-11 rounded-[14px] px-4";

export const PUBLIC_LINK_CREATE_BUTTON_CLASSNAME =
  "ui-text-button-label h-11 min-h-11 w-auto max-w-full self-start rounded-full px-6";

export const DURATION_EQUAL_BUTTONS_GROUP_CLASSNAME =
  "grid w-full grid-cols-3 gap-2";
export const DURATION_EQUAL_BUTTON_CLASSNAME = "min-h-11 min-w-0 px-3";

/** The final share action aligns cleanly with the card's left and right edges. */
export const SHARE_CONFIRM_ACTIONS_CLASSNAME = "w-full";

export const SHARE_CONFIRM_PRIMARY_CTA_CLASSNAME =
  "ui-text-button-label h-[50px] min-h-[50px] w-full rounded-full bg-[color:var(--app-accent)] text-[color:var(--app-accent-fg)] hover:bg-[color:var(--app-accent)]/90 disabled:bg-black/10 disabled:text-black/35 disabled:opacity-100 dark:disabled:bg-white/10 dark:disabled:text-white/35";

export const SHARE_CONFIRM_SECONDARY_CTA_CLASSNAME =
  "ui-text-button-label h-11 min-h-11 w-full rounded-[14px] bg-transparent text-[color:var(--app-accent)] hover:bg-transparent";

export const INLINE_LINK_COPY_BAR_CLASSNAME =
  "flex min-w-0 items-center gap-2 rounded-xl border border-[color:var(--app-separator)] bg-[color:var(--app-secondary-surface)] pl-3.5 pr-1.5 py-1";

export const INLINE_LINK_COPY_BUTTON_CLASSNAME =
  "ui-text-button-label inline-flex min-h-11 shrink-0 items-center justify-center gap-1.5 rounded-lg px-2.5 text-[13px] font-semibold text-[color:var(--app-accent)] transition-colors hover:bg-[color:var(--app-neutral-fill)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)] disabled:opacity-60";
