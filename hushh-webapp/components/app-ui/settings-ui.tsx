"use client";

import {
  Children,
  cloneElement,
  createContext,
  isValidElement,
  useCallback,
  useEffect,
  useContext,
  useId,
  useRef,
  useState,
} from "react";
import type {
  FocusEvent,
  MouseEvent,
  PointerEvent,
  ReactElement,
  ReactNode,
} from "react";
import {
  CaretRightIcon as ChevronRight,
  XIcon as X,
} from "@/components/icons";
import { Slot } from "radix-ui";

import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer";
import {
  Sheet,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  CardTitle,
  PageSubtitle,
  RowDescription,
  RowLabel,
  SectionLabel,
  TrailingAction,
  TrailingValue,
} from "@/components/app-ui/typography";
import { useIsMobile } from "@/hooks/use-mobile";
import { MaterialRipple } from "@hushh/morphy/ui/material-ripple";
import { Icon, SegmentedTabs } from "@hushh/morphy/ui";
import { TaskSheetContent, TaskDialogContent, TaskSurfaceBody, TaskSurfaceFooter } from "@hushh/morphy/ui/task-surfaces";
import { cn } from "@/lib/utils";

const INTERACTIVE_HTML_TAGS = new Set([
  "a",
  "button",
  "details",
  "input",
  "option",
  "select",
  "summary",
  "textarea",
]);

function isKnownInteractiveComponent(type: unknown): boolean {
  if (typeof type !== "function" && typeof type !== "object") {
    return false;
  }
  const typedComponent = type as { displayName?: string; name?: string };
  const displayName =
    typeof typedComponent.displayName === "string" &&
    typedComponent.displayName.trim()
      ? typedComponent.displayName
      : typeof typedComponent.name === "string"
        ? typedComponent.name
        : "";
  const normalized = displayName.trim().toLowerCase();
  if (!normalized) {
    return false;
  }
  return [
    "button",
    "checkbox",
    "combobox",
    "dropdownmenutrigger",
    "input",
    "menubutton",
    "radio",
    "select",
    "switch",
    "textarea",
  ].includes(normalized);
}

/**
 * Props that make an element a control whatever its component is called.
 *
 * Component names cannot be relied on: the production build emits components
 * as anonymous functions (`.s(["Switch",0,function({className:e,...})` in the
 * Turbopack output), so `Switch.name` is "" there and a name check that works
 * in development silently fails in production. A row with a trailing <Switch>
 * then rendered as a <button> wrapped around the switch's own <button>, and
 * toggling the switch also opened the row. The handler a caller hands a control
 * survives minification, so it is checked first.
 */
const INTERACTIVE_PROP_NAMES = [
  "onClick",
  "onChange",
  "onCheckedChange",
  "onValueChange",
  "onPressedChange",
  "onSelect",
  "onOpenChange",
] as const;

function hasInteractiveProps(props: Record<string, unknown>): boolean {
  if (typeof props.href === "string") return true;
  if ("checked" in props || "defaultChecked" in props) return true;
  return INTERACTIVE_PROP_NAMES.some(
    (name) => typeof props[name] === "function",
  );
}

function containsInteractiveNode(node: ReactNode): boolean {
  return Children.toArray(node).some((child) => {
    if (!isValidElement(child)) {
      return false;
    }

    if (
      typeof child.type === "string" &&
      INTERACTIVE_HTML_TAGS.has(child.type)
    ) {
      return true;
    }

    const childProps = (child.props ?? {}) as Record<string, unknown> & {
      children?: ReactNode;
    };
    if (hasInteractiveProps(childProps)) {
      return true;
    }

    if (isKnownInteractiveComponent(child.type)) {
      return true;
    }

    return containsInteractiveNode(childProps.children);
  });
}

/**
 * What counts as a control of its own inside a row with a row action.
 *
 * A click whose target sits inside one of these belongs to that control and
 * never to the row. Kept as one list so the pointer-events rule that lets these
 * receive the press and the click delegation that ignores them cannot drift.
 */
const NESTED_CONTROL_SELECTOR =
  'a[href],button,input,select,textarea,label,summary,[role="button"],[role="checkbox"],[role="switch"],[role="radio"],[role="combobox"],[role="link"],[role="menuitem"],[role="slider"]';

/**
 * The row's content layer ignores the pointer so a press anywhere on it lands
 * on the full-row action beneath; nested controls opt back in. The selector
 * mirrors NESTED_CONTROL_SELECTOR (Tailwind needs it as a literal).
 */
const CONTENT_LAYER_POINTER_CLASSNAME =
  "pointer-events-none [&_:is(a[href],button,input,select,textarea,label,summary,[role=button],[role=checkbox],[role=switch],[role=radio],[role=combobox],[role=link],[role=menuitem],[role=slider])]:pointer-events-auto";

/** A trailing node that owns its own action keeps every press but the chevron's. */
const OWNED_TRAILING_POINTER_CLASSNAME =
  "[&>:not([data-slot=settings-row-chevron])]:pointer-events-auto";
const OWNED_TRAILING_SELECTOR =
  '[data-slot="settings-row-trailing"] > :not([data-slot="settings-row-chevron"])';

function isNestedControlClick(
  target: EventTarget | null,
  row: HTMLElement,
  trailingOwnsClicks: boolean,
): boolean {
  // React bubbles events through portals, so a menu opened from a trailing
  // control would otherwise reach the row. Only this row's own DOM counts.
  if (!(target instanceof Element) || !row.contains(target)) return true;
  const control = target.closest(NESTED_CONTROL_SELECTOR);
  if (
    control &&
    row.contains(control) &&
    control.getAttribute("data-slot") !== "settings-row-action"
  ) {
    return true;
  }
  return trailingOwnsClicks && Boolean(target.closest(OWNED_TRAILING_SELECTOR));
}

export { SegmentedTabs };

type SettingsPresentation = {
  separatorInset?: boolean;
  density?: "compact" | "comfortable";
  rowSizing?: "content" | "uniform";
};

const SettingsPresentationContext = createContext<SettingsPresentation>({});

/**
 * Establishes one grouped-list presentation for a route family. Feature
 * panels can keep composing SettingsGroup/SettingsRow without restating the
 * owning shell's separator and density choices on every nested row.
 */
export function SettingsPresentationProvider({
  separatorInset,
  density,
  rowSizing,
  children,
}: SettingsPresentation & { children: ReactNode }) {
  return (
    <SettingsPresentationContext.Provider value={{ separatorInset, density, rowSizing }}>
      {children}
    </SettingsPresentationContext.Provider>
  );
}

const SETTINGS_ICON_TONE_CLASSNAME = {
  accent:
    "bg-[color:var(--app-accent-surface)] text-[color:var(--app-accent-deep)] dark:bg-[color:var(--app-accent-surface)] dark:text-[color:var(--app-accent-bright)]",
  blue: "bg-[color:var(--app-accent-surface)] text-[color:var(--app-accent-deep)] dark:bg-[color:var(--app-accent-surface)] dark:text-[color:var(--app-accent-bright)]",
  purple:
    "bg-[color:var(--app-accent-surface)] text-[color:var(--app-accent-deep)] dark:bg-[color:var(--app-accent-surface)] dark:text-[color:var(--app-accent-bright)]",
  green:
    "bg-[rgba(52,199,89,0.12)] text-[#34C759] dark:bg-[rgba(48,209,88,0.20)] dark:text-[#30D158]",
  orange:
    "bg-[rgba(255,159,10,0.12)] text-[#FF9F0A] dark:bg-[rgba(255,159,10,0.20)] dark:text-[#FFD60A]",
  red: "bg-[rgba(255,59,48,0.12)] text-[#FF3B30] dark:bg-[rgba(255,69,58,0.20)] dark:text-[#FF6961]",
  // People, circles and private sharing. Added because the tone vocabulary was
  // smaller than the semantics: `accent`, `blue` and `purple` are byte-identical
  // above, so "these are PEOPLE" had no colour of its own and every row that
  // meant it rendered as the same action blue as "Share location".
  //
  // Reads --app-indigo rather than carrying its own literals: the value already
  // existed a second time in globals.css (the profile screens' icon-tone
  // override), so a hardcoded pair here made one colour live in two files with
  // nothing binding them. Same 12%/20% tile recipe as the rest, and the token
  // brightens for dark the way --app-warning and --app-destructive do.
  indigo:
    "bg-[color-mix(in_srgb,var(--app-indigo)_12%,transparent)] text-[color:var(--app-indigo)] dark:bg-[color-mix(in_srgb,var(--app-indigo)_20%,transparent)] dark:text-[color:var(--app-indigo)]",
  gray: "bg-[#E5E5EA] text-[#6E6E73] dark:bg-[rgba(142,142,147,0.28)] dark:text-[#D1D1D6]",
  capability: "bg-transparent text-current shadow-none ring-0",
  transparent: "bg-transparent text-current shadow-none ring-0",
} as const;

type SettingsIconTone = keyof typeof SETTINGS_ICON_TONE_CLASSNAME;

export function SettingsGroup({
  eyebrow,
  title,
  titleControl,
  titleAction,
  description,
  toolbar,
  children,
  embedded = false,
  density,
  separatorInset,
  rowSizing,
  className,
  headingClassName,
  shellClassName,
  contentClassName,
  contentId,
  testId = "settings-group",
}: {
  eyebrow?: string;
  title?: ReactNode;
  /** Replaces the static heading with a section selector, keeping button semantics. */
  titleControl?: ReactNode;
  /**
   * A control that belongs to this section, shown at the end of the heading
   * row.
   *
   * It renders as a SIBLING of the heading, never inside it. The heading
   * carries `role="heading"`, and a button placed within one is both invalid
   * and unusable: a screen reader folds the control's label into the heading's
   * accessible name, and interactive content inside a heading is not something
   * assistive tech offers a way to reach.
   *
   * Optional, and absent by default -- with nothing passed the heading block
   * renders exactly the markup it always has, so the other consumers of this
   * component are untouched.
   */
  titleAction?: ReactNode;
  description?: ReactNode;
  /**
   * A control that acts on THIS group's rows -- a search field over the list
   * it filters, for instance. It sits between the heading and the card, so the
   * heading that names the list and the sentence explaining how to use it are
   * both read before the control they describe. Placed above the heading, the
   * field arrived before anything had said what it searched, and the
   * supporting line ("Search by name.") ended up UNDER the box it was
   * instructing -- pointing backwards at a control the reader had already
   * passed.
   */
  toolbar?: ReactNode;
  children: ReactNode;
  embedded?: boolean;
  /**
   * Sets the row/heading density for every SettingsRow in this group. When
   * omitted, embedded groups use the compact grouped-list recipe while
   * full-page groups retain the roomier settings-screen rhythm.
   */
  density?: "compact" | "comfortable";
  /**
   * Opt-in iOS inset-grouped separators: hairlines that start after the leading
   * icon (aligned to the text) instead of full-width dividers. Default false
   * preserves the existing full-width `divide-y` for all other consumers.
   */
  separatorInset?: boolean;
  /** Bounded navigation groups share the tallest readable sibling height.
   * Information-heavy lists retain content sizing; neither policy clips text. */
  rowSizing?: "content" | "uniform";
  className?: string;
  /**
   * Tunes the heading block's own spacing.
   *
   * The block carries `mt-7` because a settings SCREEN stacks groups down a
   * page and 28px is what separates one section from the last. Inside a
   * bottom sheet there is no previous section -- the group is the first thing
   * under a header that has already introduced it -- so that 28px lands as a
   * gap between the sheet's own title and the list it is titling. Reported on
   * the Add people sheet as "search bahut jyada neeche aa raha".
   *
   * A caller-supplied class rather than a `compact` boolean: the value that is
   * wrong here is a margin, and the surfaces that need to change it are the
   * ones that own their own vertical rhythm.
   */
  headingClassName?: string;
  /** Lets a bounded manager make the shared group shell a flex viewport. */
  shellClassName?: string;
  /** Lets a bounded manager make the shared row stack the scroll owner. */
  contentClassName?: string;
  /** Id for the rows wrapper, so a group can be the panel of a
   *  disclosure whose `aria-controls` has to name something stable. */
  contentId?: string;
  testId?: string;
}) {
  const presentation = useContext(SettingsPresentationContext);
  const resolvedSeparatorInset =
    separatorInset ?? presentation.separatorInset ?? false;
  const resolvedDensity =
    density ?? presentation.density ?? (embedded ? "compact" : "comfortable");
  const resolvedRowSizing = rowSizing ?? presentation.rowSizing ?? "content";
  const shell = (
    <div
      data-ui-role="grouped-card"
      data-slot="settings-group-shell"
      data-settings-density={resolvedDensity}
      className={cn(
        // Inset settings groups use the compact card radius and flat grouped
        // Apple surfaces; separators inside the card carry the structure.
        "relative isolate overflow-hidden rounded-[var(--settings-group-radius)]",
        resolvedDensity === "compact"
          ? "[--settings-group-radius:var(--app-card-radius-compact,16px)]"
          : "[--settings-group-radius:var(--app-card-radius-standard,18px)]",
        "bg-[color:var(--app-card-surface-default-solid)] shadow-[var(--app-card-shadow-standard)] ring-0",
        !embedded && "sm:rounded-[var(--settings-group-radius)]",
        shellClassName,
      )}
    >
      <div
        className={cn(
          "relative isolate",
          resolvedRowSizing === "uniform" && "grid auto-rows-fr",
          resolvedSeparatorInset
            ? "group/settings-list"
            : "divide-y divide-border/60",
          contentClassName,
        )}
        id={contentId}
        data-inset-separators={resolvedSeparatorInset ? "true" : undefined}
        data-settings-row-sizing={resolvedRowSizing}
      >
        {children}
      </div>
    </div>
  );

  return (
    <section
      className={cn("w-full", className)}
      data-settings-density={resolvedDensity}
      data-testid={testId}
    >
      {eyebrow || title || titleControl || description || titleAction ? (
        <div
          data-settings-group-header=""
          className={cn(
            "flex items-start justify-between gap-3 px-1",
            resolvedDensity === "compact" ? "mb-1.5 mt-4" : "mb-2 mt-7",
            headingClassName,
          )}
        >
          <div className="min-w-0 flex-1 space-y-[var(--settings-heading-stack-gap)]">
            {titleControl ??
              (eyebrow || title ? (
                <SectionLabel
                  compact={resolvedDensity === "compact"}
                  data-slot="settings-group-heading"
                  role="heading"
                  aria-level={embedded ? 3 : 2}
                  className="flex flex-wrap items-center gap-x-2 gap-y-1 text-pretty [overflow-wrap:anywhere]"
                >
                  {eyebrow ? <span>{eyebrow}</span> : null}
                  {title ? <span>{title}</span> : null}
                </SectionLabel>
              ) : null)}
            {description ? (
              <RowDescription
                compact={resolvedDensity === "compact"}
                data-slot="settings-group-description"
                className="max-w-2xl [overflow-wrap:anywhere]"
              >
                {description}
              </RowDescription>
            ) : null}
          </div>
          {titleAction ? (
            // `shrink-0` so the control keeps its full width and the title
            // wraps instead -- the reverse squeezes a button until its label
            // truncates, which is how a section action stops being readable at
            // 320px.
            <div className="shrink-0">{titleAction}</div>
          ) : null}
        </div>
      ) : null}
      {toolbar ? (
        <div
          data-slot="settings-group-toolbar"
          className={cn(
            resolvedDensity === "compact" ? "mb-2" : "mb-3",
            // Without a heading above it there is no `mt-7` to sit under, so
            // the control would hug whatever preceded the group.
            !(eyebrow || title || titleControl || description) &&
              (resolvedDensity === "compact" ? "mt-4" : "mt-7"),
          )}
        >
          {toolbar}
        </div>
      ) : null}
      <SettingsPresentationProvider
        separatorInset={resolvedSeparatorInset}
        density={resolvedDensity}
        rowSizing={resolvedRowSizing}
      >
        {shell}
      </SettingsPresentationProvider>
    </section>
  );
}

const SETTINGS_ICON_PLAYING_ATTR = "data-settings-icon-playing";
const SHORTCUT_ICON_PLAYING_ATTR = "data-shortcut-icon-playing";
const SETTINGS_ICON_CYCLE_CLEAR_MS = 760;

const activeSettingsIconFinishes = new Set<() => void>();
let settingsIconGlobalGuardsInstalled = false;

function ensureSettingsIconGlobalGuards() {
  if (settingsIconGlobalGuardsInstalled || typeof window === "undefined") return;
  settingsIconGlobalGuardsInstalled = true;
  const drainAll = () => {
    for (const stop of [...activeSettingsIconFinishes]) stop();
  };
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) drainAll();
  });
  if (typeof window.matchMedia === "function") {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    mq?.addEventListener?.("change", () => {
      if (mq.matches) drainAll();
    });
  }
}

function isReducedMotionActive(): boolean {
  return Boolean(
    typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)")?.matches,
  );
}

/**
 * Zero-rerender, O(1)-listener single-cycle hover/focus/tap-start latch for SettingsRow glyphs.
 * Mutates only data attributes on the row shell via event.currentTarget so zero refs are read
 * during render and neither row copy nor trailing controls rerender.
 */
export function useSettingsRowIconMotion<T extends HTMLElement = HTMLDivElement>(
  enabled: boolean,
) {
  const rowRef = useRef<T | null>(null);
  const timerRef = useRef<number>(0);
  const playingRef = useRef(false);
  const ownsShortcutAttrRef = useRef(false);
  const finishRef = useRef<() => void>(() => {});

  const finish = useCallback(() => {
    if (timerRef.current) {
      window.clearTimeout(timerRef.current);
      timerRef.current = 0;
    }
    playingRef.current = false;
    activeSettingsIconFinishes.delete(finishRef.current);
    const row = rowRef.current;
    if (!row) return;
    row.removeAttribute(SETTINGS_ICON_PLAYING_ATTR);
    if (ownsShortcutAttrRef.current) {
      ownsShortcutAttrRef.current = false;
      row.removeAttribute(SHORTCUT_ICON_PLAYING_ATTR);
    }
  }, []);

  useEffect(() => {
    finishRef.current = finish;
    return () => finish();
  }, [finish]);

  const start = useCallback(
    (row: T | null) => {
      if (!enabled || playingRef.current || !row) return;
      if (typeof document === "undefined" || document.hidden || isReducedMotionActive()) {
        return;
      }
      rowRef.current = row;
      ensureSettingsIconGlobalGuards();
      playingRef.current = true;
      finishRef.current = finish;
      activeSettingsIconFinishes.add(finishRef.current);
      row.setAttribute(SETTINGS_ICON_PLAYING_ATTR, "true");
      if (!row.querySelector("[data-weave-loop]")) {
        ownsShortcutAttrRef.current = true;
        row.setAttribute(SHORTCUT_ICON_PLAYING_ATTR, "true");
      }
      timerRef.current = window.setTimeout(finish, SETTINGS_ICON_CYCLE_CLEAR_MS);
    },
    [enabled, finish],
  );

  return enabled
    ? {
        onPointerEnter: (event: PointerEvent<T>) => {
          if (event.pointerType !== "touch") start(event.currentTarget);
        },
        onPointerDownCapture: (event: PointerEvent<T>) => {
          start(event.currentTarget);
        },
        onTouchStartCapture: (event: React.TouchEvent<T>) => {
          start(event.currentTarget);
        },
        onFocusCapture: (event: FocusEvent<T>) => {
          if (
            event.target instanceof Element &&
            event.target.matches(":focus-visible")
          ) {
            start(event.currentTarget);
          }
        },
        onClickCapture: (event: MouseEvent<T>) => {
          start(event.currentTarget);
        },
      }
    : {};
}

export function SettingsRow({
  asChild = false,
  children,
  icon,
  leading,
  leadingInteractive = false,
  title,
  description,
  trailing,
  trailingInteractive = false,
  onClick,
  chevron = false,
  disabled = false,
  tone = "default",
  iconTone = "gray",
  density,
  layout = "settings",
  textOverflow = "wrap",
  stackTrailingOnMobile = false,
  className,
  voiceControlId,
  voiceActionId,
  voiceLabel,
  voicePurpose,
  ariaPressed,
  ariaLabel,
  describeContent = false,
  testId = "settings-row",
}: {
  asChild?: boolean;
  children?: ReactNode;
  icon?: React.ComponentType<any>;
  leading?: ReactNode;
  /** The leading avatar owns profile access independently of the row action. */
  leadingInteractive?: boolean;
  title: ReactNode;
  description?: ReactNode;
  trailing?: ReactNode;
  /** The trailing node owns its own action even when component identity is opaque. */
  trailingInteractive?: boolean;
  onClick?: () => void;
  chevron?: boolean;
  disabled?: boolean;
  tone?: "default" | "destructive";
  /** Semantic leading-icon treatment; independent from destructive action tone. */
  iconTone?: SettingsIconTone;
  /** Compact, single-line settings rows for dense grouped menus. */
  density?: "compact" | "comfortable";
  /** Person lists use a 40px face and a stable 68px text/separator start. */
  layout?: "settings" | "person";
  /**
   * Keeps compact navigation rows to one title and one supporting line while
   * leaving the complete accessible text in the DOM. Content-heavy settings
   * rows continue to wrap by default.
   */
  textOverflow?: "wrap" | "truncate";
  stackTrailingOnMobile?: boolean;
  className?: string;
  voiceControlId?: string;
  voiceActionId?: string;
  voiceLabel?: string;
  voicePurpose?: string;
  /** Selected state for button-backed toggle rows. */
  ariaPressed?: boolean;
  /**
   * Explicit accessible name for a row that is itself the control.
   *
   * A selectable row's button otherwise takes its name from the title, so
   * it announces "Trusted B" -- the subject, with no verb. Callers that
   * turn a whole row into a select/toggle affordance pass the action here
   * ("Select Trusted B for private sharing") so the control still says
   * what it does. Omit it and the title-derived name is used, unchanged.
   */
  ariaLabel?: string;
  /** Read the visible description even when an explicit action name is supplied. */
  describeContent?: boolean;
  testId?: string;
}) {
  const presentation = useContext(SettingsPresentationContext);
  const contentId = useId();
  const descriptionId = describeContent && description ? `${contentId}-description` : undefined;
  const resolvedDensity = density ?? presentation.density ?? "comfortable";
  const resolvedAsChild = asChild && isValidElement(children);
  const isInteractive =
    !disabled && (typeof onClick === "function" || resolvedAsChild);
  const rowMotionProps =
    useSettingsRowIconMotion(!disabled && Boolean(icon || leading));
  const shouldStackTrailing = stackTrailingOnMobile && Boolean(trailing);
  const hasInteractiveTrailing =
    trailingInteractive || containsInteractiveNode(trailing);
  const splitPrimaryAction = Boolean(
    !asChild && onClick && (hasInteractiveTrailing || leadingInteractive),
  );
  const Comp = resolvedAsChild
    ? Slot.Root
    : onClick && !splitPrimaryAction
      ? "button"
      : "div";
  const rowRadiusClassName =
    "[--settings-row-top-radius:0px] [--settings-row-bottom-radius:0px] first:[--settings-row-top-radius:calc(var(--settings-group-radius)-1px)] last:[--settings-row-bottom-radius:calc(var(--settings-group-radius)-1px)] [border-top-left-radius:var(--settings-row-top-radius)] [border-top-right-radius:var(--settings-row-top-radius)] [border-bottom-left-radius:var(--settings-row-bottom-radius)] [border-bottom-right-radius:var(--settings-row-bottom-radius)]";
  const separatorInsetClassName =
    // An inset separator aligns with an icon well. Rows without a leading visual
    // need a full-width hairline; otherwise the divider appears arbitrarily cut
    // off, as it did on Connect's plain-text rows.
    layout === "person"
      ? "group-data-[inset-separators=true]/settings-list:after:left-[68px] group-data-[inset-separators=true]/settings-list:after:right-4"
      : leading
        // Custom leading content has caller-owned geometry; retain its existing
        // separator contract instead of assuming it is the built-in icon size.
        ? resolvedDensity === "compact"
          ? "group-data-[inset-separators=true]/settings-list:after:left-[58px] group-data-[inset-separators=true]/settings-list:after:right-4"
          : "group-data-[inset-separators=true]/settings-list:after:left-[62px] group-data-[inset-separators=true]/settings-list:after:right-4"
        : icon
          ? resolvedDensity === "compact"
            ? "group-data-[inset-separators=true]/settings-list:after:left-[calc(var(--settings-row-px)+28px+var(--settings-row-gap))] group-data-[inset-separators=true]/settings-list:after:right-[var(--settings-row-px)]"
            : "group-data-[inset-separators=true]/settings-list:after:left-[calc(var(--settings-row-px)+34px+var(--settings-row-gap))] group-data-[inset-separators=true]/settings-list:after:right-[var(--settings-row-px)]"
          : "group-data-[inset-separators=true]/settings-list:after:left-0 group-data-[inset-separators=true]/settings-list:after:right-0";
  const rowShellClassName = cn(
    "group/settings-row relative isolate overflow-hidden bg-transparent",
    presentation.rowSizing === "uniform" && "h-full",
    resolvedDensity === "compact" && "[--settings-row-py:8px]",
    layout === "person" &&
      "[--settings-row-px:16px] [--settings-row-py:12px] [--settings-row-gap:12px] [--settings-row-stack-indent:52px]",
    // iOS-style separator — active only inside SettingsGroup with
    // separatorInset and hidden on the final row. Its start is derived from
    // whether this row actually has a leading visual.
    "group-data-[inset-separators=true]/settings-list:after:pointer-events-none group-data-[inset-separators=true]/settings-list:after:absolute group-data-[inset-separators=true]/settings-list:after:bottom-0 group-data-[inset-separators=true]/settings-list:after:h-px group-data-[inset-separators=true]/settings-list:after:bg-[color:var(--app-separator)] group-data-[inset-separators=true]/settings-list:after:content-[''] last:after:hidden",
    separatorInsetClassName,
    rowRadiusClassName,
    disabled && "cursor-not-allowed opacity-60",
    className,
  );
  const resolvedIconTone: SettingsIconTone =
    tone === "destructive" && iconTone !== "capability" && iconTone !== "transparent"
      ? "red"
      : iconTone;
  const isCapabilityTone =
    resolvedIconTone === "capability" || resolvedIconTone === "transparent";
  // In a split row the full-row action sits BESIDE the content, so it takes
  // its name from the content by reference -- the same name it had when it
  // wrapped the content -- and the content itself is hidden from assistive
  // tech so the row is announced once. Content that holds a control of its own
  // stays exposed.
  const hideSplitContent =
    splitPrimaryAction &&
    !leadingInteractive &&
    !containsInteractiveNode(title) &&
    !containsInteractiveNode(description) &&
    !containsInteractiveNode(leading);
  const mainContent = (
    <div
      id={splitPrimaryAction ? contentId : undefined}
      data-slot="settings-row-main"
      aria-hidden={hideSplitContent || undefined}
      className={cn(
        "relative z-0 flex min-w-0 gap-[var(--settings-row-gap)]",
        shouldStackTrailing ? "items-start sm:items-center" : "items-center",
      )}
    >
      {leading ? (
        <span
          className={cn(
            "inline-flex shrink-0 self-center",
            layout === "person" && "w-10 justify-center",
          )}
        >
          {leading}
        </span>
      ) : icon ? (
        <span
          data-ui-role="settings-icon"
          data-slot="settings-row-icon"
          data-icon-tone={resolvedIconTone}
          className={cn(
            // Keep settings icons as iOS-style rounded-square utility wells,
            // or clean transparent canvas for capability duotone icons.
            "inline-flex shrink-0 items-center justify-center self-center",
            layout === "person"
              ? "size-10 rounded-full"
              : resolvedDensity === "compact"
                ? "h-7 w-7"
                : "h-[34px] w-[34px]",
            isCapabilityTone
              ? "!bg-transparent !shadow-none !ring-0 text-current"
              : cn(
                  resolvedDensity === "compact"
                    ? "rounded-[7px]"
                    : "rounded-[10px] sm:rounded-[10px]",
                  SETTINGS_ICON_TONE_CLASSNAME[resolvedIconTone],
                ),
          )}
        >
          <Icon
            icon={icon}
            // A semantic tone owns both halves of an icon tile: the wrapper
            // paints the background and the glyph inherits its contrasting
            // foreground. Registry icons carry authored colours for their
            // transparent/capability presentation, so explicitly override
            // those defaults only when the icon sits on a coloured tile.
            color={isCapabilityTone ? undefined : "currentColor"}
            size={
              isCapabilityTone
                ? resolvedDensity === "compact"
                  ? 22
                  : 24
                : resolvedDensity === "compact"
                  ? 16
                  : 17
            }
          />
        </span>
      ) : null}
      <div data-slot="settings-row-copy" className="min-w-0 flex-1 space-y-0.5">
        <RowLabel
          as="div"
          compact={resolvedDensity === "compact"}
          data-slot="settings-row-title"
          className={cn(
            textOverflow === "truncate"
              ? "truncate whitespace-nowrap"
              : "[overflow-wrap:anywhere]",
            tone === "destructive" && "text-destructive",
          )}
        >
          {title}
        </RowLabel>
        {description ? (
          <RowDescription
            as="div"
            compact={resolvedDensity === "compact"}
            data-slot="settings-row-description"
            id={descriptionId}
            className={
              textOverflow === "truncate"
                ? "truncate whitespace-nowrap"
                : "[overflow-wrap:anywhere]"
            }
          >
            {description}
          </RowDescription>
        ) : null}
      </div>
    </div>
  );
  const renderedTrailing =
    typeof trailing === "string" || typeof trailing === "number" ? (
      <TrailingValue>{trailing}</TrailingValue>
    ) : (
      trailing
    );
  const trailingContent =
    renderedTrailing || chevron ? (
      <div
        data-slot="settings-row-trailing"
        className={cn(
          "relative z-0 flex max-w-full shrink-0 items-center justify-end self-center gap-2.5 pr-0.5 sm:pr-1",
          splitPrimaryAction &&
            trailingInteractive &&
            OWNED_TRAILING_POINTER_CLASSNAME,
          // A wide inline trailing value must never squeeze the title into a
          // one-word-per-line column (a statement label did exactly that on
          // the phone). The bound lives on the grid track (fit-content(58%),
          // below), which resolves against the row. It used to be a
          // max-width here, where 58% resolved against an auto track sized
          // from this very box: every value was cut to 58% of itself ("Equi…",
          // "+..") and each chevron landed at a different x. A stacked
          // trailing owns its own line and is not bounded.
          !shouldStackTrailing && "min-w-0 shrink justify-self-end [&>*]:min-w-0 [&>*]:truncate sm:shrink-0",
          shouldStackTrailing &&
            "w-full min-w-0 justify-between pl-[var(--settings-row-stack-indent,2.65rem)] pt-1 sm:w-auto sm:justify-end sm:pl-0 sm:pt-0",
        )}
      >
        {renderedTrailing}
        {chevron ? (
          <ChevronRight
            aria-hidden
            data-slot="settings-row-chevron"
            className={cn(
              "h-4 w-4 shrink-0 text-[color:var(--app-tertiary-label)] transition-transform",
              isInteractive && "group-hover:translate-x-0.5",
            )}
          />
        ) : null}
      </div>
    ) : null;

  // One row geometry for every row shape: the padding, minimum height and
  // grid live here once, so a row with a trailing control is exactly as tall
  // and as indented as one without.
  const rowGridClassName = cn(
    "relative isolate grid w-full px-[var(--settings-row-px)] py-[var(--settings-row-py)] text-left",
    presentation.rowSizing === "uniform" && "h-full",
    resolvedDensity === "compact" ? "min-h-[48px]" : "min-h-[60px]",
    layout === "person" && "min-h-[72px]",
    shouldStackTrailing
      ? "grid-cols-1 gap-y-[var(--settings-row-stack-gap)] sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center sm:gap-x-[var(--settings-row-gap)] sm:gap-y-0"
      : "grid-cols-[minmax(0,1fr)_fit-content(58%)] items-center gap-x-[var(--settings-row-gap)] sm:grid-cols-[minmax(0,1fr)_auto]",
  );
  // The row's focus ring. Inset, at the row's own corners: an outset ring
  // (the old `ring-offset-2`) is drawn outside the row, where the row's and
  // the group's `overflow-hidden` clip it away, so keyboard focus was
  // invisible on a full-width row.
  const rowFocusRingClassName =
    "rounded-[inherit] focus:outline-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/70";
  const sharedClassName = cn(
    rowGridClassName,
    "touch-manipulation appearance-none overflow-hidden border-0 bg-transparent outline-hidden ring-0 [-webkit-tap-highlight-color:transparent]",
    isInteractive && cn("transition-[box-shadow]", rowFocusRingClassName),
  );
  const rowActionClassName = cn(
    // The ONE interactive surface of a row that also holds a control.
    //
    // This used to be an inner button wrapped around the title alone, with
    // padding of its own inside the grid's padding, its own ripple and its own
    // focus ring, while the trailing controls and chevron sat beside it. It
    // drew a box inside the row (inset 16px, stopping short of the trailing
    // side) and only that box was clickable: "a double box ... the entire
    // thing should be clickable and not layering inside just for the title".
    //
    // Now it is laid over the whole row, edge to edge at the row's radius,
    // beneath a content layer that lets presses fall through to it. Nested
    // controls opt back into the pointer and sit above it, so they stay
    // independently operable without a surface of their own.
    "absolute inset-0 z-[1] block touch-manipulation appearance-none overflow-hidden border-0 bg-transparent p-0 outline-hidden ring-0 [-webkit-tap-highlight-color:transparent] disabled:cursor-not-allowed",
    "transition-[box-shadow]",
    rowFocusRingClassName,
  );
  const rowDataProps = {
    "data-testid": testId,
    "data-tone": tone,
    "data-settings-density": resolvedDensity,
    "data-row-layout": layout,
  };
  const voiceProps = {
    "data-voice-control-id": voiceControlId || undefined,
    "data-voice-action-id": voiceActionId || undefined,
    "data-voice-label":
      voiceLabel || (typeof title === "string" ? title : undefined),
    "data-voice-purpose":
      voicePurpose ||
      (typeof description === "string" ? description : undefined),
  };
  const asChildContent = resolvedAsChild
    ? cloneElement(
        children as ReactElement,
        undefined,
        mainContent,
        trailingContent,
        isInteractive ? (
          <MaterialRipple
            variant="none"
            effect="fade"
            disabled={disabled}
            disableHover
            className="z-10"
          />
        ) : null,
      )
    : children;

  if (splitPrimaryAction) {
    // Clicks are taken at the row, not the action button: a press on the
    // content falls through to the button in a browser, and the click then
    // bubbles here either way, so title, empty space, count and chevron all
    // reach the one action. Keyboard activation of the button arrives here as
    // the same click. A nested control's click is left to that control.
    const handleRowClick = (event: MouseEvent<HTMLDivElement>) => {
      if (disabled || !onClick) return;
      if (
        isNestedControlClick(
          event.target,
          event.currentTarget,
          trailingInteractive,
        )
      ) {
        return;
      }
      onClick();
    };
    return (
      // Not a second control: the keyboard and assistive-tech surface is the
      // button inside; this only collects its bubbled clicks.
      <div
        className={rowShellClassName}
        {...rowDataProps}
        {...rowMotionProps}
        data-row-surface="overlay"
        onClick={handleRowClick}
      >
        {/*
          The same hover surface the non-split row draws. It sits on the shell,
          so it spans the full row and takes the shell's radius.
        */}
        {!disabled ? (
          <span
            aria-hidden
            className={cn(
              "pointer-events-none absolute inset-0 z-0 rounded-[inherit] bg-transparent transition-[background-color] duration-100 ease-out group-active/settings-row:duration-0 motion-reduce:transition-none",
              "[@media(hover:hover)]:group-hover/settings-row:bg-foreground/[0.04] group-active/settings-row:bg-foreground/[0.065]",
            )}
          />
        ) : null}
        <button
          type="button"
          data-slot="settings-row-action"
          disabled={disabled}
          aria-pressed={ariaPressed}
          aria-label={ariaLabel}
          aria-describedby={descriptionId}
          aria-labelledby={ariaLabel ? undefined : contentId}
          className={rowActionClassName}
          {...voiceProps}
        >
          <MaterialRipple
            variant="none"
            effect="fade"
            disabled={disabled}
            disableHover
          />
        </button>
        <div
          data-slot="settings-row-content"
          className={cn(
            rowGridClassName,
            "z-[2]",
            CONTENT_LAYER_POINTER_CLASSNAME,
          )}
        >
          {mainContent}
          {trailingContent}
        </div>
      </div>
    );
  }

  if (resolvedAsChild) {
    return (
      <div
        className={rowShellClassName}
        {...rowDataProps}
        {...rowMotionProps}
      >
        <Comp
          {...(!resolvedAsChild
            ? { "aria-disabled": (disabled && !leadingInteractive) || undefined }
            : {})}
          className={sharedClassName}
          {...voiceProps}
        >
          {asChildContent}
        </Comp>
      </div>
    );
  }

  return (
    <div
      className={rowShellClassName}
      {...rowDataProps}
      {...rowMotionProps}
    >
      {isInteractive ? (
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute inset-0 z-[1] rounded-[inherit] bg-transparent transition-[background-color] duration-100 ease-out group-active/settings-row:duration-0 motion-reduce:transition-none",
            "[@media(hover:hover)]:group-hover/settings-row:bg-foreground/[0.04] group-active/settings-row:bg-foreground/[0.065]",
          )}
        />
      ) : null}
      <Comp
        {...(!asChild && onClick
          ? {
              type: "button" as const,
              onClick,
              disabled,
              "aria-pressed": ariaPressed,
              "aria-label": ariaLabel,
              "aria-describedby": descriptionId,
            }
          : { "aria-disabled": (disabled && !leadingInteractive) || undefined })}
        className={sharedClassName}
        {...voiceProps}
      >
        <>
          {mainContent}
          {trailingContent}
        </>
        {isInteractive ? (
          <MaterialRipple
            variant="none"
            effect="fade"
            disabled={disabled}
            disableHover
            className="z-10"
          />
        ) : null}
      </Comp>
    </div>
  );
}

export type AdaptiveDetailSurfaceProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Controlled callers without a DialogTrigger own the surviving return target. */
  onCloseAutoFocus?: (event: Event) => void;
  leading?: ReactNode;
  eyebrow?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  bodyClassName?: string;
  /** Shared token classes applied inside the Drawer/Dialog portal. */
  surfaceClassName?: string;
  contentClassName?: string;
  /** On a phone: a full-screen drawer, a bottom sheet, or the same centred dialog as on a wide screen. */
  mobilePresentation?: "fullscreen" | "sheet" | "dialog";
  /** False where the page already moves the surface above the keyboard, so the drawer does not move it a second time. */
  repositionInputs?: boolean;
  /** Guided tasks retain one bottom sheet across responsive breakpoints. */
  presentation?: "adaptive" | "sheet";
  /** Direct-decision sheets may omit a redundant visual X. */
  showCloseButton?: boolean;
  /** Draggable mobile sheets can use the handle as their only close affordance. */
  showMobileCloseButton?: boolean;
  desktopMaxWidthClassName?: string;
  desktopMaxWidth?: string;
  taskSize?: "form" | "detail";
  /** Keep record identities complete when the caller cannot safely abbreviate them. */
  headerTextOverflow?: "truncate" | "wrap";
};

/** The one cross-app, adaptive record-detail surface. */
export function AdaptiveDetailSurface({
  open,
  onOpenChange,
  onCloseAutoFocus,
  leading,
  eyebrow,
  title,
  description,
  children,
  footer,
  bodyClassName,
  surfaceClassName,
  contentClassName,
  mobilePresentation = "fullscreen",
  repositionInputs,
  presentation = "adaptive",
  showCloseButton = true,
  showMobileCloseButton = showCloseButton,
  desktopMaxWidthClassName,
  desktopMaxWidth,
  taskSize,
  headerTextOverflow = "truncate",
}: AdaptiveDetailSurfaceProps) {
  const isMobileViewport = useIsMobile();
  // Wait for the media-query decision: switching Dialog to Drawer mid-open
  // briefly creates two iOS portals for query-backed selections.
  const [presentationReady, setPresentationReady] = useState(false);

  useEffect(() => {
    setPresentationReady(true);
  }, []);

  // Lock presentation while open so crossing desktop/mobile breakpoints mid-wizard
  // never swaps Dialog <-> Sheet and wipes in-progress user selections.
  const [lockedMobile, setLockedMobile] = useState<boolean | null>(null);
  useEffect(() => {
    if (presentationReady && open && lockedMobile === null) {
      setLockedMobile(isMobileViewport);
    } else if (!open && lockedMobile !== null) {
      setLockedMobile(null);
    }
  }, [open, isMobileViewport, lockedMobile, presentationReady]);
  const isMobile =
    open && lockedMobile !== null ? lockedMobile : isMobileViewport;
  const fallbackDescription =
    typeof title === "string" && title.trim()
      ? `${title.trim()} panel`
      : "Panel details";
  if (open && !presentationReady) {
    return null;
  }

  const titleOverflowClassName =
    headerTextOverflow === "wrap"
      ? "whitespace-normal break-words [overflow-wrap:anywhere]"
      : "truncate";
  const descriptionOverflowClassName =
    headerTextOverflow === "wrap"
      ? "whitespace-normal break-words [overflow-wrap:anywhere]"
      : "line-clamp-2";

  const closeButton = (
    <button data-slot="task-close"
      type="button"
      aria-label="Close detail panel"
      onClick={() => onOpenChange(false)}
      className={cn(
        "group absolute right-4 top-4 z-20 isolate inline-flex h-11 w-11 touch-manipulation items-center justify-center overflow-hidden rounded-full",
        "border border-transparent bg-[color:var(--app-neutral-fill)] text-[color:var(--app-secondary-label)]",
        "transition-[transform,color,background-color,opacity] duration-100 ease-out motion-reduce:transition-none active:enabled:duration-0 active:enabled:opacity-80 hover:bg-[color:var(--app-neutral-fill-strong)] hover:text-foreground",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
      )}
    >
      <Icon icon={X} size="xs" />
      <MaterialRipple variant="none" effect="fade" disableHover className="z-10" />
    </button>
  );

  if (presentation === "sheet" || (isMobile && mobilePresentation !== "dialog")) {
    if (mobilePresentation === "sheet" || presentation === "sheet") {
      return (
        <Sheet open={open} onOpenChange={onOpenChange} modal>
          <TaskSheetContent size={taskSize}
            side="bottom"
            contentDragDismiss={false}
            onCloseAutoFocus={onCloseAutoFocus}
            showCloseButton={showMobileCloseButton}
            className={cn("gap-0", surfaceClassName, contentClassName)}
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              (event.currentTarget as HTMLElement).focus();
            }}
          >
            <SheetHeader className="morphy-theme-content">
              <div
                className={cn(
                  "flex min-w-0 items-center gap-3 text-left",
                  showMobileCloseButton && "pr-10",
                )}
              >
                {leading ? <div className="shrink-0">{leading}</div> : null}
                <div className="min-w-0 text-left">
                  {eyebrow ? (
                    <SectionLabel as="p">{eyebrow}</SectionLabel>
                  ) : null}
                  <SheetTitle
                    className={cn(
                      "ui-text-navigation-title",
                      titleOverflowClassName,
                    )}
                  >
                    {title}
                  </SheetTitle>
                  <SheetDescription
                    className={cn(
                      "ui-text-row-description",
                      descriptionOverflowClassName,
                      !description && "sr-only",
                    )}
                  >
                    {description ?? fallbackDescription}
                  </SheetDescription>
                </div>
              </div>
            </SheetHeader>
            <TaskSurfaceBody className={bodyClassName}>{children}</TaskSurfaceBody>
            {footer ? (
              <TaskSurfaceFooter>
                {footer}
              </TaskSurfaceFooter>
            ) : null}
          </TaskSheetContent>
        </Sheet>
      );
    }

    return (
      <Drawer open={open} onOpenChange={onOpenChange} modal repositionInputs={repositionInputs}>
        <DrawerContent
          onCloseAutoFocus={onCloseAutoFocus}
          respectNativePresentationRegions={mobilePresentation === "fullscreen"}
          className={cn(
            "bg-[color:var(--app-card-surface-default-solid)] shadow-[var(--app-card-shadow-feature)]",
            mobilePresentation === "fullscreen"
              ? "h-[100dvh] max-h-[100dvh] rounded-none border-none"
              : "max-h-[calc(85dvh-var(--kb-height,0px))] rounded-t-[var(--app-card-radius-feature)] border-t border-[color:var(--app-card-border-standard)]",
            surfaceClassName,
            contentClassName,
          )}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            (e.currentTarget as HTMLElement).focus();
          }}
        >
          <DrawerHeader className="morphy-theme-content sticky top-0 z-10 border-b border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] px-4 pt-8 pb-2 pr-16 text-left sm:px-5 sm:pt-6 sm:pb-3 sm:pr-16">
            <div className="flex min-w-0 items-center gap-3 text-left">
              {leading ? <div className="shrink-0">{leading}</div> : null}
              <div className="min-w-0 text-left">
                {eyebrow ? <SectionLabel as="p">{eyebrow}</SectionLabel> : null}
                <DrawerTitle
                  className={cn(
                    "ui-text-navigation-title",
                    titleOverflowClassName,
                  )}
                >
                  {title}
                </DrawerTitle>
                <DrawerDescription
                  className={cn(
                    "ui-text-row-description",
                    descriptionOverflowClassName,
                    !description && "sr-only",
                  )}
                >
                  {description ?? fallbackDescription}
                </DrawerDescription>
              </div>
            </div>
            {showMobileCloseButton ? closeButton : null}
          </DrawerHeader>
          <div
            className={cn(
              "min-h-0 flex-1 overflow-y-auto bg-[color:var(--app-card-surface-default-solid)] px-3 pb-[calc(var(--app-safe-area-bottom-effective,env(safe-area-inset-bottom,0px))+2rem)] pt-2 sm:px-4 sm:pt-3",
              bodyClassName,
            )}
          >
            {children}
          </div>
          {footer ? (
            <div className="border-t border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] px-4 py-4">
              {footer}
            </div>
          ) : null}
        </DrawerContent>
      </Drawer>
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange} modal>
      <TaskDialogContent size={taskSize ?? "lg"}
        data-settings-detail-panel="true"
        onCloseAutoFocus={onCloseAutoFocus}
        showCloseButton={false}
        style={desktopMaxWidth ? { maxWidth: desktopMaxWidth } : undefined}
        className={cn(
          "w-[calc(100%-1.5rem)] overflow-hidden p-0",
          desktopMaxWidthClassName || (!taskSize && "sm:!max-w-[720px]"),
          surfaceClassName,
          contentClassName,
        )}
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          (e.currentTarget as HTMLElement).focus();
        }}
      >
        <DialogHeader className="morphy-theme-content">
          <div
            className={cn(
              "flex min-w-0 items-center gap-3 text-left",
              showCloseButton && "pr-12",
            )}
          >
            {leading ? <div className="shrink-0">{leading}</div> : null}
            <div className="min-w-0 text-left">
              {eyebrow ? <SectionLabel as="p">{eyebrow}</SectionLabel> : null}
              <DialogTitle
                className={cn(
                  "ui-text-navigation-title",
                  titleOverflowClassName,
                )}
              >
                {title}
              </DialogTitle>
              <DialogDescription
                className={cn(
                  "ui-text-row-description",
                  descriptionOverflowClassName,
                  !description && "sr-only",
                )}
              >
                {description ?? fallbackDescription}
              </DialogDescription>
            </div>
          </div>
          {showCloseButton ? closeButton : null}
        </DialogHeader>
        <TaskSurfaceBody className={bodyClassName}>{children}</TaskSurfaceBody>
        {footer ? (
          <TaskSurfaceFooter>
            {footer}
          </TaskSurfaceFooter>
        ) : null}
      </TaskDialogContent>
    </Dialog>
  );
}

/** Compatibility name for existing settings callers. */
export function SettingsDetailPanel(props: AdaptiveDetailSurfaceProps) {
  return <AdaptiveDetailSurface {...props} />;
}

export {
  CardTitle,
  PageSubtitle,
  RowDescription,
  RowLabel,
  SectionLabel,
  TrailingAction,
  TrailingValue,
};
