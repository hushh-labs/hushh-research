/**
 * Geometry for Connect's search row, in one place both the screen and the
 * browser layout contract read from.
 *
 * The row is now only the search field. QA found the older side-by-side
 * search/select row clipped on a phone: the placeholder rendered as
 * "Search people by nam". Three separate things were spending the row's width,
 * and only one of them was the label:
 *
 *  1. The placeholder was five words where two carry the meaning.
 *  2. The toggle said "Select multiple" -- ~55px explaining a mode whose own
 *     section description already explains it.
 *  3. The field reserved `pr-11` (44px) for the clear button at all times,
 *     including while empty -- i.e. at exactly the moment the placeholder is
 *     the only thing in the field and the button does not exist.
 *
 * Values live here rather than inline so `e2e/connect-circle-cta.layout.spec.ts`
 * can measure the real strings. A fixture that hand-copies them stops proving
 * anything the first time one changes.
 */

/** The narrowest supported phone has to be able to read all of it. */
export const CONNECT_SEARCH_PLACEHOLDER = "Search by name or mail";

/**
 * Compact 36px pill shell matching the 36px Connect segmented tab strip above it.
 * Right padding collapses when the concentric 36px clear button is present.
 */
export const CONNECT_SEARCH_SHELL_CLASSNAME =
  "relative flex h-9 min-h-9 w-full items-center rounded-full border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-neutral-fill)] pl-3.5 transition-[background-color,border-color,box-shadow] focus-within:border-[color:var(--app-accent)] focus-within:ring-[color:var(--app-focus-ring)] focus-within:ring-[3px]";

/** Used while the shell has no clear button, keeping left and right insets equal. */
export const CONNECT_SEARCH_SHELL_PLAIN_CLASSNAME = "pr-3.5";

/** Used while the concentric 36px clear button occupies the right endcap. */
export const CONNECT_SEARCH_SHELL_CLEARABLE_CLASSNAME = "pr-0";

/** Leading magnifying glass sized to the 14px body rung with an 8px text gap. */
export const CONNECT_SEARCH_ICON_CLASSNAME =
  "pointer-events-none mr-2 size-3.5 shrink-0 text-[color:var(--app-secondary-label)]";

/** Clips the compensated mobile input cleanly between the icon and right edge. */
export const CONNECT_SEARCH_VIEWPORT_CLASSNAME =
  "relative h-full min-w-0 flex-1 overflow-hidden";

/**
 * Computed font-size stays 16px on mobile/touch so iOS Safari never auto-zooms
 * on focus, while scale-[0.875] over a 114.2857% box paints exact 14px visuals
 * matching the One 16/14/12 body rung. Desktop (>=768px fine pointer) renders
 * native 14px at scale-100.
 */
export const CONNECT_SEARCH_INPUT_CLASSNAME =
  "absolute left-0 top-1/2 h-[114.2857%] min-h-0 w-[114.2857%] origin-left -translate-y-1/2 scale-[0.875] rounded-none border-0 border-transparent bg-transparent px-0 py-0 shadow-none focus-visible:border-transparent focus-visible:ring-0 [--connect-input-size:16px] [--type-input-value-size:var(--connect-input-size)] [--type-input-value-line:var(--one-type-body-line)] md:[@media(pointer:fine)]:static md:[@media(pointer:fine)]:top-auto md:[@media(pointer:fine)]:h-full md:[@media(pointer:fine)]:w-full md:[@media(pointer:fine)]:translate-y-0 md:[@media(pointer:fine)]:scale-100 md:[@media(pointer:fine)]:[--connect-input-size:var(--one-type-body-size)]";

/** Concentric clear button with a 44px touch target over the 36px right endcap. */
export const CONNECT_SEARCH_CLEAR_BUTTON_CLASSNAME =
  "relative z-10 flex size-9 min-h-9 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:text-foreground before:absolute before:-inset-1 before:content-['']";

/**
 * Directory people are compact rows in one column at every width, the same
 * anatomy as Connect's own connections and Feed's person rows. Status, invite
 * and paging rows share that column.
 */
export const CONNECT_DIRECTORY_CONTENT_CLASSNAME = "grid min-w-0 grid-cols-1";

/**
 * The selection toggle, at a fixed width so switching between "Select"
 * and "Cancel" cannot resize the directory header beside it.
 *
 * 72px clears the wider "Cancel" label while keeping the directory name as
 * the dominant control in the header.
 */
export const CONNECT_SELECT_TOGGLE_CLASSNAME =
  "ui-text-compact-button-label h-11 min-h-11 w-[72px] shrink-0 rounded-full px-0";

/** Gap between the field and the toggle (`gap-2`). */
export const CONNECT_SEARCH_ROW_GAP_PX = 8;

/* ------------------------------------------------------------------ */
/* The pager at the foot of the directory card.                        */
/* ------------------------------------------------------------------ */

/**
 * THE PAGER ROW.
 *
 * One quiet footer row inside the grouped list. Phone widths show only the
 * visible range and icon buttons; larger widths add the compact page-size
 * control only when it can help.
 *
 * `justify-between` rather than a spacer, and both clusters keep their
 * intrinsic width, so the row's total is measured rather than assumed. See
 * `connect-circle-cta.layout.spec.ts`, which fails the moment it wraps at any
 * shipped phone width.
 */
export const CONNECT_PAGER_ROW_CLASSNAME =
  "flex min-h-14 items-center justify-between gap-3 border-t border-[color:var(--app-card-border-standard)] px-4 py-1 shadow-none";

/**
 * The per-page select.
 *
 * The label is the value: "20 per page". It stays compact and disappears on
 * phone widths where page size is fixed.
 */
export const CONNECT_PAGE_SIZE_TRIGGER_CLASSNAME =
  "ui-text-compact-button-label h-11 min-h-11 w-auto min-w-[108px] shrink-0 rounded-full border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-secondary-fill)] px-3 shadow-none hover:bg-[color:var(--app-tertiary-fill)]";

/**
 * Visible range, not page chrome. Tabular numbers keep the footer steady while
 * moving through the directory.
 */
export const CONNECT_PAGE_STATUS_CLASSNAME =
  "ui-text-helper-text tabular-nums text-[color:var(--app-secondary-label)]";

/**
 * Prev, Next and "Load more connections". Lives here rather than in the screen
 * so the browser contract can measure the button the screen really renders.
 */
export const CONNECT_PAGER_BUTTON_CLASSNAME =
  "ui-text-compact-button-label h-11 min-h-11 rounded-full px-4";

/**
 * Previous/next only. Icon buttons, never filled pills; the full 44px hit area
 * remains visible even when disabled.
 */
export const CONNECT_PAGER_BUTTON_EXTRA_CLASSNAME =
  "!h-11 !min-h-11 !w-11 !min-w-11 rounded-full bg-transparent !p-0 text-[color:var(--app-secondary-label)] shadow-none hover:bg-[color:var(--app-secondary-fill)] hover:text-[color:var(--app-label)] disabled:opacity-35";
