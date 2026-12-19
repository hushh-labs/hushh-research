/**
 * One Agent Typography Token Layer (Apple Design §15).
 *
 * The single typed source of truth for the One 3-tier typography hierarchy
 * (Title -> Heading/Label/Body -> Caption/Action). Components opt into a
 * semantic role rather than repeating raw pixel sizes, so retuning the entire
 * One UX scale later is a single-block edit in `app/globals.css` (`--one-type-*`).
 *
 * PRESENTATION ONLY — no React, no state, no data access, no imports from
 * feature code. Every class string resolves through the CSS custom properties
 * in `app/globals.css`, which use `rem` units (1rem / 0.875rem / 0.75rem =
 * 16px / 14px / 12px at 1x root) so user Dynamic Type preferences scale
 * proportionally, paired with Google Sans Flex `font-optical-sizing: auto`,
 * inverse leading, and size-specific tracking.
 */

export type OneTypeRole =
  | "title"
  | "heading"
  | "label"
  | "body"
  | "caption"
  | "action";

export const ONE_TYPE_ROLES: readonly OneTypeRole[] = Object.freeze([
  "title",
  "heading",
  "label",
  "body",
  "caption",
  "action",
] as const);

/** Attribute value applied to every One agent root and portaled overlay. */
export const ONE_TYPE_SCALE_ATTR = "16-14-12" as const;

/** Spreadable opt-in prop for One agent shells, dialogs, sheets, and menus. */
export const ONE_TYPE_SCALE_PROPS = Object.freeze({
  "data-one-type-scale": ONE_TYPE_SCALE_ATTR,
} as const);

export interface OneTypeCssVarSet {
  readonly size: string;
  readonly line: string;
  readonly weight: string;
  readonly tracking: string;
}

const defineVars = (role: OneTypeRole): OneTypeCssVarSet =>
  Object.freeze({
    size: `--one-type-${role}-size`,
    line: `--one-type-${role}-line`,
    weight: `--one-type-${role}-weight`,
    tracking: `--one-type-${role}-tracking`,
  });

/** Canonical CSS custom property names defined once in `:root` (`app/globals.css`). */
export const ONE_TYPE_CSS_VARS: Readonly<Record<OneTypeRole, OneTypeCssVarSet>> =
  Object.freeze({
    title: defineVars("title"),
    heading: defineVars("heading"),
    label: defineVars("label"),
    body: defineVars("body"),
    caption: defineVars("caption"),
    action: defineVars("action"),
  });

/**
 * Semantic role -> Tailwind v4 `@theme inline` utility recipe.
 * Each utility (`text-one-*`) binds `font-size`, `line-height`, and
 * `letter-spacing` directly to its `--one-type-*` custom properties.
 */
export const ONE_TYPOGRAPHY: Readonly<Record<OneTypeRole, string>> =
  Object.freeze({
    title: "text-one-title font-semibold text-balance",
    heading: "text-one-heading font-semibold",
    label: "text-one-label font-[550]",
    body: "text-one-body font-normal",
    caption: "text-one-caption font-normal",
    action: "text-one-action font-[550]",
  });

/** Return the canonical class string for a One semantic typography role. */
export function oneTypeClass(role: OneTypeRole): string {
  return ONE_TYPOGRAPHY[role];
}

/** Return the `data-one-type-role` attribute pair for elements inside a One scale root. */
export function oneTypeRoleProps(role: OneTypeRole): {
  readonly "data-one-type-role": OneTypeRole;
} {
  return { "data-one-type-role": role };
}
