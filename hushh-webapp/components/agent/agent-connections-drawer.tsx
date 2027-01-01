"use client";

import { displayConversationLabel } from "./agent-history-sidebar";
import { useChatHistorySearch, type ChatHistorySearch } from "@/lib/agent/use-chat-history-search";
import { useNativeHistoryPresentation, type HistoryPort } from "./native-history-presentation";

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useCallback,
  type ReactNode,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { usePathname } from "next/navigation";
import { unwindBackLayer } from "@/lib/navigation/back-layers";
import { useNativeNavigationBlockedUntilSettled } from "@/lib/capacitor/native-navigation";
import { useNativeFullWindowOverlayReady } from "@/lib/capacitor/native-presentation-regions";
import { useIsMobile } from "@/hooks/use-mobile";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { AppChatHistoryEdgeGesture } from "@/components/app-ui/app-chat-history-edge-gesture";
import { RetainedSidePane } from "@/components/app-ui/retained-side-pane";
import { useNativePanelPresentation } from "@/lib/capacitor/native-panel-presentation";

const selector =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

function isNestedSheetContent(
  element: Element | null,
  drawerNode: HTMLDivElement | null,
): boolean {
  if (!element) return false;
  const sheet = element.closest('[data-slot="sheet-content"]');
  return Boolean(sheet && sheet !== drawerNode);
}

function isEditableFocusTarget(element: Element | null): boolean {
  if (!(element instanceof HTMLElement)) return false;
  return (
    element.tagName === "INPUT" ||
    element.tagName === "TEXTAREA" ||
    element.isContentEditable
  );
}

// A drawer with Connectors returns to that control. Keep each fallback in its
// own querySelector call and never auto-focus an editable input/textarea on
// drawer open so mobile browsers do not pop the software keyboard before the
// user taps Search.
function focusHistoryControl(panel: HTMLElement | null) {
  if (!panel) return;
  const target =
    panel.querySelector<HTMLElement>("[data-chat-connectors-button]:enabled") ??
    panel.querySelector<HTMLElement>("[data-chat-new-button]:enabled") ??
    panel.querySelector<HTMLElement>("[data-agent-history-close]:enabled") ??
    panel.querySelector<HTMLElement>("[data-agent-history-close] button:enabled") ??
    panel.querySelector<HTMLElement>("[data-agent-history-controls] > button:enabled") ??
    panel.querySelector<HTMLElement>("[data-agent-history-controls] button:enabled") ??
    panel;
  target.focus({ preventScroll: true });
}

export type ConnectionsDrawerMode = "chats" | "connections";

export type ConnectionsDrawerState = {
  open: boolean;
  mode: ConnectionsDrawerMode;
};

/** Closing resets to chats; the hamburger always targets chat navigation. */
export function transitionConnectionsDrawer(
  state: ConnectionsDrawerState,
  action: { type: "set-open"; open: boolean } | { type: "toggle-chats" },
): ConnectionsDrawerState {
  if (action.type === "toggle-chats")
    return { open: !state.open, mode: "chats" };
  return { open: action.open, mode: action.open ? state.mode : "chats" };
}

/** History stays mounted on the left; connectors use the shared modal/sheet.
 * Neither surface replaces the transcript or its unsent draft. */
export function AgentConnectionsDrawer({
  open,
  onOpenChange,
  mode,
  externalModalOpen,
  chats,
  connections,
  triggerRef,
  fallbackFocusRef,
  gestureSurfaceRef,
  gestureEnabled = false,
  presentationKey,
  onGestureOpen,
  onRestoreHistoryFocus,
  historyRenderer = "web",
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: ConnectionsDrawerMode;
  externalModalOpen: boolean;
  chats: ReactNode;
  connections: ReactNode;
  triggerRef: RefObject<HTMLButtonElement | null>;
  fallbackFocusRef?: RefObject<HTMLButtonElement | null>;
  gestureSurfaceRef?: RefObject<HTMLElement | null>;
  gestureEnabled?: boolean;
  presentationKey?: string;
  onGestureOpen?: () => void;
  /** Owning Chat chrome handles native/DOM return exactly once. */
  onRestoreHistoryFocus?: () => void;
  historyRenderer?: "web" | "preparing" | "native" | "blocked";
}) {
  const pathname = usePathname();
  const drawer = useRef<HTMLDivElement>(null);
  const scrim = useRef<HTMLDivElement>(null);
  const isMobile = useIsMobile();
  const [presentationReady, setPresentationReady] = useState(false);
  const [connectorHost, setConnectorHost] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    const host = document.createElement("div");
    host.className = "h-full min-h-0";
    setConnectorHost(host);
    setPresentationReady(true);
    return () => host.remove();
  }, []);
  // Radix replaces its content implementation when an external Picker takes
  // modal ownership. Keep the stateful panel in one stable portal so that
  // handoff (or a breakpoint change) cannot abort OAuth/Picker or lose drafts.
  const attachConnectorHost = useCallback((node: HTMLDivElement | null) => {
    if (node && connectorHost) node.appendChild(connectorHost);
  }, [connectorHost]);
  const historyOpen = open && historyRenderer === "web" && mode === "chats";
  const historyReady = useNativeFullWindowOverlayReady(historyOpen);
  const historyDisplayed = historyOpen && historyReady;
  const attachNativePanel = useNativePanelPresentation("history", presentationKey ?? null, drawer, historyOpen);
  const historyActive = useRef(historyOpen);
  useLayoutEffect(() => { historyActive.current = historyOpen; }, [historyOpen]);
  useNativeNavigationBlockedUntilSettled(historyOpen, "chat-history", drawer);
  const connectorsOpen = open && historyRenderer === "web" && mode === "connections";
  const connectorActive = useRef(connectorsOpen);
  useLayoutEffect(() => { connectorActive.current = connectorsOpen; }, [connectorsOpen]);
  const rendererOwner = useRef(historyRenderer);
  useLayoutEffect(() => { rendererOwner.current = historyRenderer; }, [historyRenderer]);
  const returnFocus = useRef<HTMLElement | null>(null);
  const modalActive = useRef(externalModalOpen);
  const restoreFocus = useCallback(() => {
    const target = [returnFocus.current, triggerRef.current, fallbackFocusRef?.current]
      .find((element) => element?.isConnected && !element.closest("[inert], [hidden]"));
    target?.focus({ preventScroll: true });
  }, [triggerRef, fallbackFocusRef]);
  useLayoutEffect(() => {
    modalActive.current = externalModalOpen;
  }, [externalModalOpen]);
  const focused = () =>
    Array.from(
      drawer.current?.querySelectorAll<HTMLElement>(selector) ?? [],
    ).filter(
      (element) =>
        !element.closest("[hidden], [inert]") && element.offsetParent !== null,
    );
  // Read at open time only: switching views while open must not move focus.
  const modeAtOpen = useRef(mode);
  const wasHistoryOpen = useRef(false);
  useLayoutEffect(() => {
    modeAtOpen.current = mode;
  }, [mode]);
  useLayoutEffect(() => {
    if (!open || historyRenderer !== "web") return;
    wasHistoryOpen.current = modeAtOpen.current === "chats";
    // WebKit pointer activation doesn't focus buttons; an explicit trigger
    // reference restores focus reliably for both pointer and keyboard users.
    returnFocus.current = triggerRef.current;
    // Entry completion owns autofocus. Avoid forcing layout during the opening
    // commit; the existing keyboard gap handler admits Escape and Tab meanwhile.
  }, [open, triggerRef, historyRenderer]);
  useLayoutEffect(() => {
    if (!historyDisplayed || mode !== "chats" || externalModalOpen) return;
    const active = document.activeElement;
    // Returning from Connectors makes its focused Back control inert in this
    // commit. Transfer focus before paint, not after a later animation frame,
    // so a second Escape cannot be delivered to the retired child.
    if (active instanceof HTMLElement && active.closest("[hidden], [inert]")) {
      const target =
        focused().find((element) => !isEditableFocusTarget(element)) ??
        drawer.current;
      target?.focus({ preventScroll: true });
    }
  }, [historyDisplayed, mode, externalModalOpen]);
  useEffect(() => {
    if (open) return;
    if (modeAtOpen.current === "chats" && onRestoreHistoryFocus) {
      // Do not race native focus return with an independent DOM focus path.
      if (returnFocus.current !== null || wasHistoryOpen.current) onRestoreHistoryFocus();
      wasHistoryOpen.current = false; returnFocus.current = null; return;
    }
    // Passive closed-state effect runs after sibling inert attributes clear.
    restoreFocus();
    returnFocus.current = null;
  }, [open, restoreFocus, onRestoreHistoryFocus]);
  useEffect(() => {
    if (!historyDisplayed || modalActive.current) return;
    let current = true;
    const initialFocus = document.activeElement;
    const frame = requestAnimationFrame(() => {
      const body = drawer.current;
      // The whole panel translates. Focusing its footer while clipped can
      // be refused (or scroll the panel).
      // Only finite entry motion owns this wait, never child loading spinners.
      const entry = body?.getAnimations?.().filter(animation =>
        (animation.effect as KeyframeEffect | null)?.target === body &&
        animation.effect?.getComputedTiming().iterations !== Infinity,
      ) ?? [];
      void Promise.allSettled(entry.map(animation => animation.finished)).then(() => {
        if (!current || body !== drawer.current || modalActive.current || drawer.current?.closest("[inert]") ||
            document.activeElement !== initialFocus) return;
        focusHistoryControl(drawer.current);
      });
    });
    return () => { current = false; cancelAnimationFrame(frame); };
  }, [mode, historyDisplayed]);
  useEffect(() => {
    if (!historyOpen) return;
    const escape = (event: globalThis.KeyboardEvent) => {
      if (!historyActive.current || event.defaultPrevented || modalActive.current) return;
      const target = event.target;
      if (event.key === "Escape") {
        // Yield to higher-layer Radix portals and to the drawer's own React
        // onKeyDown handler (e.g., clearing a non-empty search query first).
        if (
          target instanceof Element &&
          (target.closest(
            '[data-slot="dialog-content"], [data-slot="alert-dialog-content"], [data-radix-popper-content-wrapper], [role="menu"], [role="listbox"]',
          ) ||
            isNestedSheetContent(target, drawer.current) ||
            drawer.current?.contains(target))
        ) {
          return;
        }
        event.preventDefault();
        onOpenChange(false);
        return;
      }
      // Recover only the brief focus gap while entering/switching views. Some
      // engines retain the authored trigger until the body's entry completes.
      const inFocusGap = target === document.body ||
        target === document.documentElement ||
        target === triggerRef.current || target === returnFocus.current;
      if (!inFocusGap) return;
      if (event.key === "Tab") {
        event.preventDefault();
        const elements = focused();
        (event.shiftKey ? elements.at(-1) : elements[0])?.focus({ preventScroll: true });
      }
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [historyOpen, onOpenChange, triggerRef]);
  const keyDown = (event: KeyboardEvent) => {
    if (externalModalOpen || event.defaultPrevented) return;
    if (event.key === "Escape") {
      // A dialog opened from the drawer is a separate top layer. React portal
      // events still bubble through this tree; leave its Escape to Radix.
      if (
        event.target instanceof Element &&
        (event.target.closest('[data-slot="dialog-content"], [data-slot="alert-dialog-content"]') ||
          isNestedSheetContent(event.target, drawer.current))
      ) {
        return;
      }
      event.stopPropagation();
      onOpenChange(false);
      return;
    }
    if (event.key !== "Tab") return;
    const elements = focused();
    const first = elements[0];
    const last = elements.at(-1);
    if (!first) {
      event.preventDefault();
      return;
    }
    if (event.shiftKey && (document.activeElement === first || document.activeElement === drawer.current)) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };
  const connectorContentProps = {
    showCloseButton: false,
    onOpenAutoFocus: (event: Event) => {
      if (modalActive.current) event.preventDefault();
    },
    onCloseAutoFocus: (event: Event) => {
      event.preventDefault();
      // Radix may finish closing after History has already reopened. The old
      // presentation must not steal focus from that newer interaction layer.
      if (rendererOwner.current !== "web" || connectorActive.current || modalActive.current) return;
      if (historyActive.current) {
        const active = document.activeElement;
        // A bottom sheet's grabber may retain focus through exit. Complete the
        // handoff after Radix releases its trap, preserving newer History input.
        if (
          active === document.body ||
          (active instanceof HTMLElement &&
            (active.closest('[data-connector-host], [data-slot="dialog-content"]') ||
              isNestedSheetContent(active, drawer.current)))
        ) {
          focusHistoryControl(drawer.current);
        }
        return;
      }
      restoreFocus();
    },
    onInteractOutside: (event: Event) => {
      if (externalModalOpen) event.preventDefault();
    },
    onEscapeKeyDown: (event: Event) => {
      if (event.defaultPrevented) return;
      if (modalActive.current) { event.preventDefault(); return; }
      // Radix observes Escape before the child React handler. Let the existing
      // route-scoped Back owner unwind Connectors before dismissing History.
      if (rendererOwner.current === "web" && connectorActive.current && unwindBackLayer(pathname)) event.preventDefault();
    },
  };
  return (
    <>
      {gestureSurfaceRef ? <AppChatHistoryEdgeGesture
        enabled={historyRenderer === "web" && presentationReady && gestureEnabled && mode === "chats" && !externalModalOpen}
        open={historyOpen}
        presentationKey={presentationKey}
        surfaceRef={gestureSurfaceRef} drawerRef={drawer} motionRef={drawer} scrimRef={scrim}
        onOpen={onGestureOpen ?? (() => onOpenChange(true))}
        onClose={() => onOpenChange(false)} /> : null}
      {connectorHost && createPortal(connections, connectorHost)}
      {historyRenderer === "web" && presentationReady && (isMobile ? (
        <Sheet open={connectorsOpen} onOpenChange={onOpenChange} modal={!externalModalOpen}>
          <SheetContent {...connectorContentProps} side="bottom" contentDragDismiss={false} className="h-[85dvh] gap-0 overflow-hidden p-0">
            <SheetTitle className="sr-only">Connectors</SheetTitle>
            <div ref={attachConnectorHost} data-connector-host className="min-h-0 flex-1 overflow-hidden" inert={externalModalOpen} />
          </SheetContent>
        </Sheet>
      ) : (
        <Dialog open={connectorsOpen} onOpenChange={onOpenChange} modal={!externalModalOpen}>
          <DialogContent {...connectorContentProps} className="agent-connections-dialog h-[min(42rem,calc(100dvh-2rem))] gap-0 overflow-hidden p-0 sm:max-w-md" srDescription="Manage your connected apps.">
            <DialogTitle className="sr-only">Connectors</DialogTitle>
            <div ref={attachConnectorHost} data-connector-host className="min-h-0 flex-1 overflow-hidden" inert={externalModalOpen} />
          </DialogContent>
        </Dialog>
      ))}
      {presentationReady ? (
        <RetainedSidePane
          open={historyDisplayed}
          onOpenChange={onOpenChange}
          side="left"
          keepMounted
          externalModalOpen={externalModalOpen}
          explicitAriaHidden
          manageFocus={false}
          manageKeyboard={false}
          nativeOverlayEnabled={false}
          ariaLabel="Agent chat history"
          panelGroup="history"
          contentRef={attachNativePanel}
          overlayRef={scrim}
          onKeyDown={keyDown}
          scrimAttributes={{ "data-agent-history-scrim": "" }}
          panelAttributes={{ "data-agent-history-drawer": "" }}
        >
          <div
            hidden={mode !== "chats"}
            inert={mode !== "chats"}
            className="pointer-events-auto flex h-full min-h-0 flex-col overflow-hidden"
          >
            {historyRenderer === "web" ? chats : null}
          </div>
        </RetainedSidePane>
      ) : null}
    </>
  );
}


/** Query typing and native result updates stay inside the drawer subtree. */
export function AgentChatHistoryDrawer({ history, searchAccess, chats, ...props }: {
  history: HistoryPort;
  searchAccess: Parameters<typeof useChatHistorySearch>[0];
  chats: (search: ChatHistorySearch | undefined) => React.ReactNode;
} & Omit<React.ComponentProps<typeof AgentConnectionsDrawer>, "historyRenderer" | "chats">) {
  const search = useChatHistorySearch({ ...searchAccess, titleMatches: query => history.conversations
    .filter(conversation => displayConversationLabel(conversation).toLocaleLowerCase().includes(query.toLocaleLowerCase()))
    .map(conversation => ({ conversation, messageId: null, excerpt: "", createdAt: null })) });
  const renderer = useNativeHistoryPresentation({ ...history,
    search: history.surface === "one" ? search : undefined });
  return <AgentConnectionsDrawer {...props} historyRenderer={renderer}
    chats={chats(history.surface === "one" ? search : undefined)} />;
}
