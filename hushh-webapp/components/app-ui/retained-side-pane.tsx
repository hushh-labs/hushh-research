"use client";

import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  type CSSProperties,
} from "react";
import { createPortal } from "react-dom";
import { useNativeNavigationOverlayRef } from "@/lib/capacitor/native-navigation";
import { cn } from "@/lib/utils";
import {
  SIDE_PANE_SCRIM_EXIT_MOTION_CLASSNAME,
  SIDE_PANE_SCRIM_MOTION_CLASSNAME,
  isDuplicateSidePaneClick,
  isOpeningScrimGhostClick,
  isOpeningScrimSameGesture,
  isPrimarySidePanePointerDown,
  nowSidePaneTimestamp,
  recordSidePanePointerToggle,
  sidePaneRetainedClassName,
  type SidePaneSide,
} from "./side-pane-surface";

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (!ref) return;
  if (typeof ref === "function") ref(value);
  else (ref as { current: T | null }).current = value;
}

const FOCUSABLE_SELECTOR =
  'a[href], area[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const HIGHER_TIER_OVERLAY_SELECTOR =
  '[data-slot="dialog-content"], [data-slot="alert-dialog-content"], [data-slot="select-content"], [data-slot="popover-content"], [data-slot="dropdown-menu-content"], [data-slot="drawer-content"], [data-slot="combobox-content"]';

function isInsideHigherTierOverlay(
  target: EventTarget | null,
  panelNode: HTMLDivElement | null,
): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest(HIGHER_TIER_OVERLAY_SELECTOR)) return true;
  const sheet = target.closest('[data-slot="sheet-content"]');
  return Boolean(sheet && sheet !== panelNode);
}

function hasOwnedOpenPopup(panelNode: HTMLDivElement | null): boolean {
  if (!panelNode || typeof document === "undefined") return false;
  const expandedTriggers = panelNode.querySelectorAll<HTMLElement>(
    '[aria-expanded="true"][aria-controls]',
  );
  for (const trigger of expandedTriggers) {
    const controlsId = trigger.getAttribute("aria-controls");
    if (!controlsId) continue;
    const controlled = document.getElementById(controlsId);
    if (
      controlled &&
      !panelNode.contains(controlled) &&
      controlled.getAttribute("data-state") !== "closed"
    ) {
      return true;
    }
  }
  return false;
}

function getFocusableElements(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (node) => !node.hasAttribute("disabled") && !node.closest("[hidden], [inert]"),
  );
}

export type RetainedSidePaneProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  side: SidePaneSide;
  /** Keep the pane portalled in DOM while closed so opening only flips a GPU transform. */
  keepMounted?: boolean;
  /** Temporarily yield modal/focus/backdrop ownership to an external modal (e.g. OAuth/Picker). */
  externalModalOpen?: boolean;
  /** Emit explicit string aria-hidden ("true" / "false") for legacy DOM/native selectors. */
  explicitAriaHidden?: boolean;
  /** Disable built-in open/close autofocus when the caller owns animation-aware focus handoff. */
  manageFocus?: boolean;
  /** Disable built-in Escape/Tab trap when the caller supplies custom keyboard handling. */
  manageKeyboard?: boolean;
  /** Control whether RetainedSidePane registers its own native navigation overlay observer. */
  nativeOverlayEnabled?: boolean;
  /** Semantic accessible name for the dialog region. */
  ariaLabel?: string;
  ariaLabelledBy?: string;
  ariaDescribedBy?: string;
  nativeLayer?: string;
  testId?: string;
  panelGroup?: string;
  className?: string;
  overlayClassName?: string;
  contentRef?: Ref<HTMLDivElement>;
  overlayRef?: Ref<HTMLDivElement>;
  panelAttributes?: Record<string, string | boolean | undefined>;
  scrimAttributes?: Record<string, string | boolean | undefined>;
  onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void;
  onOpenAutoFocus?: (event: Event) => void;
  onCloseAutoFocus?: (event: Event) => void;
  onEscapeKeyDown?: (event: KeyboardEvent | globalThis.KeyboardEvent) => void;
  children: ReactNode;
};

/**
 * Unified GPU-retained Left/Right Side Pane shared across ProfilePane,
 * OneAgentProfileSheet, and AgentConnectionsDrawer.
 *
 * Eliminates Radix modal full-tree `aria-hidden` walks, `react-remove-scroll`
 * body scroll-lock reflows, and synchronous DOM mount/reparenting stalls so
 * opening and closing strictly flip a GPU compositor `translate3d` layer.
 */
export const RetainedSidePane = memo(function RetainedSidePane({
  open,
  onOpenChange,
  side,
  keepMounted = true,
  externalModalOpen = false,
  explicitAriaHidden = false,
  manageFocus = true,
  manageKeyboard = true,
  nativeOverlayEnabled = true,
  ariaLabel,
  ariaLabelledBy,
  ariaDescribedBy,
  nativeLayer,
  testId,
  panelGroup,
  className,
  overlayClassName,
  contentRef,
  overlayRef,
  panelAttributes,
  scrimAttributes,
  onKeyDown,
  onOpenAutoFocus,
  onCloseAutoFocus,
  onEscapeKeyDown,
  children,
}: RetainedSidePaneProps) {
  const [hasBeenOpened, setHasBeenOpened] = useState(open);
  const panelNodeRef = useRef<HTMLDivElement | null>(null);
  const scrimPointerActivationRef = useRef(0);
  const openedAtRef = useRef(0);
  const previousRenderOpenRef = useRef(false);
  const previousOpenRef = useRef(open);
  const openerRef = useRef<HTMLElement | null>(null);
  const onOpenAutoFocusRef = useRef(onOpenAutoFocus);
  const onCloseAutoFocusRef = useRef(onCloseAutoFocus);
  const onEscapeKeyDownRef = useRef(onEscapeKeyDown);

  useLayoutEffect(() => {
    onOpenAutoFocusRef.current = onOpenAutoFocus;
    onCloseAutoFocusRef.current = onCloseAutoFocus;
    onEscapeKeyDownRef.current = onEscapeKeyDown;
  });

  useLayoutEffect(() => {
    if (open && !previousRenderOpenRef.current) {
      openedAtRef.current = nowSidePaneTimestamp();
      scrimPointerActivationRef.current = 0;
    }
    previousRenderOpenRef.current = open;
  }, [open]);

  if (open && !keepMounted && !hasBeenOpened) {
    setHasBeenOpened(true);
  }

  const nativeOverlayRef = useNativeNavigationOverlayRef(
    overlayRef,
    nativeOverlayEnabled,
    nativeLayer,
  );
  const attachPanelBase = useCallback(
    (node: HTMLDivElement | null) => {
      panelNodeRef.current = node;
      assignRef(contentRef, node);
    },
    [contentRef],
  );
  const attachPanel = useNativeNavigationOverlayRef(
    attachPanelBase,
    nativeOverlayEnabled,
    nativeLayer,
  );

  // Focus handoff on open / close transitions without stealing focus from a
  // nested Radix transient menu or dialog.
  useEffect(() => {
    const wasOpen = previousOpenRef.current;
    previousOpenRef.current = open;
    if (!manageFocus) return;
    if (!wasOpen && open) {
      openerRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const focusEvent = new Event("focus", { cancelable: true });
      onOpenAutoFocusRef.current?.(focusEvent);
      if (!focusEvent.defaultPrevented) {
        const panel = panelNodeRef.current;
        const first = getFocusableElements(panel)[0] ?? panel;
        first?.focus({ preventScroll: true });
      }
      return;
    }
    if (wasOpen && !open) {
      const closeEvent = new Event("focus", { cancelable: true });
      onCloseAutoFocusRef.current?.(closeEvent);
      if (!closeEvent.defaultPrevented && openerRef.current?.isConnected) {
        openerRef.current.focus({ preventScroll: true });
      }
      openerRef.current = null;
    }
  }, [manageFocus, open]);

  // Document-level Escape handling while open, yielding cleanly to any higher
  // tier dialog/sheet/select/popover portal stacked above the pane.
  useEffect(() => {
    if (!open || !manageKeyboard || externalModalOpen) return;
    const handleGlobalKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target;
      if (
        isInsideHigherTierOverlay(target, panelNodeRef.current) ||
        hasOwnedOpenPopup(panelNodeRef.current)
      ) {
        return;
      }
      if (
        target instanceof Element &&
        panelNodeRef.current &&
        panelNodeRef.current.contains(target)
      ) {
        // Handled by React onKeyDown below unless default wasn't handled.
        return;
      }
      onEscapeKeyDownRef.current?.(event);
      if (event.defaultPrevented) return;
      event.preventDefault();
      onOpenChange(false);
    };
    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => window.removeEventListener("keydown", handleGlobalKeyDown);
  }, [externalModalOpen, manageKeyboard, open, onOpenChange]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      onKeyDown?.(event);
      if (!manageKeyboard || !open || externalModalOpen || event.defaultPrevented) return;
      if (event.key === "Escape") {
        const target = event.target;
        if (
          isInsideHigherTierOverlay(target, panelNodeRef.current) ||
          hasOwnedOpenPopup(panelNodeRef.current)
        ) {
          return;
        }
        onEscapeKeyDownRef.current?.(event);
        if (event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        onOpenChange(false);
        return;
      }
      if (event.key !== "Tab") return;
      const focusables = getFocusableElements(panelNodeRef.current);
      if (focusables.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus({ preventScroll: true });
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus({ preventScroll: true });
      }
    },
    [externalModalOpen, manageKeyboard, onKeyDown, onOpenChange, open],
  );

  if (!open && !keepMounted && !hasBeenOpened) return null;
  if (typeof document === "undefined") return null;

  const ariaHiddenValue = explicitAriaHidden
    ? !open || externalModalOpen
    : (!open || externalModalOpen) || undefined;

  return createPortal(
    <>
      <div
        ref={nativeOverlayRef}
        aria-hidden="true"
        data-slot="sheet-overlay"
        data-retained-side-pane-scrim=""
        data-state={open ? "open" : "closed"}
        {...scrimAttributes}
        className={cn(
          "fixed inset-0 z-(--z-sheet-overlay) touch-none bg-[color:var(--app-scrim-color)] [backdrop-filter:var(--app-scrim-filter)] [-webkit-backdrop-filter:var(--app-scrim-filter)]",
          "transition-[opacity,visibility] motion-reduce:transition-none",
          open
            ? cn("pointer-events-auto visible opacity-100", SIDE_PANE_SCRIM_MOTION_CLASSNAME)
            : cn("pointer-events-none invisible opacity-0", SIDE_PANE_SCRIM_EXIT_MOTION_CLASSNAME),
          overlayClassName,
        )}
        onPointerDown={(event) => {
          if (
            !open ||
            externalModalOpen ||
            !isPrimarySidePanePointerDown(event) ||
            isOpeningScrimSameGesture(openedAtRef.current)
          ) {
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          scrimPointerActivationRef.current = recordSidePanePointerToggle(side);
          onOpenChange(false);
        }}
        onClick={(event) => {
          if (!open || externalModalOpen) return;
          if (
            isDuplicateSidePaneClick(event, scrimPointerActivationRef.current) ||
            isOpeningScrimGhostClick(
              event,
              openedAtRef.current,
              scrimPointerActivationRef.current,
            )
          ) {
            event.preventDefault();
            return;
          }
          onOpenChange(false);
        }}
      />
      <div
        ref={attachPanel}
        role="dialog"
        tabIndex={-1}
        aria-modal={open && !externalModalOpen ? true : undefined}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        aria-hidden={ariaHiddenValue}
        inert={!open || externalModalOpen || undefined}
        data-testid={testId}
        data-slot="sheet-content"
        data-retained-side-pane={side}
        data-sheet-side={side}
        data-side-pane-side={side}
        data-app-side-pane=""
        data-native-panel-group={panelGroup}
        data-state={open ? "open" : "closed"}
        {...panelAttributes}
        // Closed, it has no use for the keyboard: its own value ends the restyle here.
        style={open ? undefined : ({ "--kb-height": "0px" } as CSSProperties)}
        onKeyDown={handleKeyDown}
        className={cn(
          "fixed z-(--z-sheet) flex flex-col outline-none",
          sidePaneRetainedClassName(side, open),
          open && "pointer-events-auto",
          className,
        )}
      >
        {children}
      </div>
    </>,
    document.body,
  );
});
