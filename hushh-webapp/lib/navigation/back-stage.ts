"use client";

import { beginMotion } from "@hushh/morphy/physics/motion-activity";
import {
  runCompositorSpring,
  SPRING_PRESETS,
  type CompositorSpringTrack,
  type SpringDriverHandle,
} from "@hushh/morphy/physics/closed-form-spring";
import { hasBackLayer, highestBackLayerDepth } from "@/lib/navigation/back-layers";
import { openPageSlide, type PageSlide } from "@/lib/navigation/page-slide";
import { resolveTopShellBackAction } from "@/lib/navigation/top-shell-back";
import { normalizeStaticExportPathname, ROUTES } from "@/lib/navigation/routes";

export type BackDrag = {
  move(dx: number): void;
  cancel(velocityPxPerSec?: number): void;
  /** Finishes off screen, then runs the authored back once. */
  commit(velocityPxPerSec: number, navigate: () => boolean | void): void;
};

const OPEN_OVERLAY =
  '[data-slot="dialog-content"][data-state="open"], [data-slot="sheet-content"][data-state="open"], [data-slot="alert-dialog-content"][data-state="open"], [role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [data-slot="command"]';

/** Match page-slide.ts parallax and shade so swiping out of a conversation feels identical. */
const CONVERSATION_PARALLAX = 0.28;
const CONVERSATION_DIM = 0.12;

type ConversationLayer = {
  container: HTMLElement;
  list: HTMLElement;
  thread: HTMLElement;
};

let activeConversationSlide: (BackDrag & { dispose(): void }) | null = null;

export function hasBlockingOverlay(): boolean {
  return document.querySelector(OPEN_OVERLAY) !== null;
}

function reducedMotion(): boolean {
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function forceStyles(element: HTMLElement, styles: Record<string, string>): () => void {
  const previous = Object.keys(styles).map(
    (name) =>
      [name, element.style.getPropertyValue(name), element.style.getPropertyPriority(name)] as const,
  );
  for (const [name, value] of Object.entries(styles)) {
    element.style.setProperty(name, value, "important");
  }
  return () => {
    for (const [name, value, priority] of previous) {
      if (element.style.getPropertyPriority(name) !== "important") continue;
      if (value) element.style.setProperty(name, value, priority);
      else element.style.removeProperty(name);
    }
  };
}

function findConversationLayer(): ConversationLayer | null {
  if (typeof document === "undefined") return null;
  const page = document.querySelector<HTMLElement>(
    '[data-direct-message-page="true"][data-chat-open="true"]',
  );
  if (!page) return null;

  let container: HTMLElement | null = null;
  let list: HTMLElement | null = null;
  let thread: HTMLElement | null = null;

  if (page.dataset.chatLane === "circles") {
    list = page.querySelector<HTMLElement>('aside[data-lane-list="circles"][data-thread-open]');
    const sibling = list?.nextElementSibling;
    thread =
      sibling instanceof HTMLElement && sibling.hasAttribute("data-thread-open")
        ? sibling
        : page.querySelector<HTMLElement>("section[data-thread-open]");
    container = list?.parentElement ?? null;
  } else {
    list = page.querySelector<HTMLElement>(':scope > aside[data-lane-list="people"]');
    thread = page.querySelector<HTMLElement>(':scope > section[aria-label="Conversation"]');
    container = page;
  }

  if (!container || !list || !thread) return null;
  // Two-column split layouts keep both the list and conversation visible side by side.
  if (getComputedStyle(list).display !== "none") return null;
  if (getComputedStyle(thread).display === "none") return null;
  return { container, list, thread };
}

/**
 * True when the current screen owns a single-pane conversation layer at depth 1
 * that can track a back drag over its revealed conversation list.
 */
export function hasDraggableBackLayer(
  pathname: string,
  searchParams: URLSearchParams,
): boolean {
  if (typeof window === "undefined" || typeof document === "undefined" || hasBlockingOverlay()) {
    return false;
  }
  const normalized = normalizeStaticExportPathname(pathname);
  if (normalized !== ROUTES.ONE_MESSAGES) return false;
  if (highestBackLayerDepth(normalized, searchParams) !== 1) return false;
  return findConversationLayer() !== null;
}

function openConversationSlide({ container, list, thread }: ConversationLayer): BackDrag | null {
  if (typeof document === "undefined" || document.visibilityState === "hidden" || reducedMotion()) {
    return null;
  }
  activeConversationSlide?.dispose();

  const width = Math.max(1, container.clientWidth || thread.clientWidth || window.innerWidth || 1);
  const canvas =
    getComputedStyle(thread).backgroundColor &&
    getComputedStyle(thread).backgroundColor !== "rgba(0, 0, 0, 0)"
      ? getComputedStyle(thread).backgroundColor
      : getComputedStyle(document.body).backgroundColor || "var(--one-chat-canvas, var(--background))";

  const restoreContainer = forceStyles(container, {
    position: getComputedStyle(container).position === "static" ? "relative" : getComputedStyle(container).position,
    overflow: "hidden",
  });
  const restoreList = forceStyles(list, {
    display: "flex",
    position: "relative",
    "z-index": "1",
    "pointer-events": "none",
    "will-change": "transform",
  });
  const restoreThread = forceStyles(thread, {
    position: "absolute",
    inset: "0",
    width: "100%",
    height: "100%",
    "z-index": "3",
    "background-color": canvas,
    "will-change": "transform",
  });

  const shade = document.createElement("div");
  shade.setAttribute("data-back-stage-shade", "");
  shade.setAttribute("aria-hidden", "true");
  shade.style.cssText =
    "position:absolute;inset:0;z-index:2;pointer-events:none;background:#000;will-change:opacity;";
  container.insertBefore(shade, thread);

  const dock = document.querySelector<HTMLElement>("[data-messages-dock]");
  const priorDockTransform = dock ? dock.style.transform : "";

  const tracks: CompositorSpringTrack[] = [
    {
      element: thread,
      property: "transform",
      format: (value) => `translate3d(${Math.max(0, value)}px, 0, 0)`,
    },
    ...(dock
      ? [
          {
            element: dock,
            property: "transform",
            format: (value) => `translate3d(${Math.max(0, value)}px, 0, 0)`,
          } satisfies CompositorSpringTrack,
        ]
      : []),
    {
      element: list,
      property: "transform",
      format: (value) =>
        `translate3d(${-CONVERSATION_PARALLAX * Math.max(0, width - value)}px, 0, 0)`,
    },
    {
      element: shade,
      property: "opacity",
      format: (value) => String(CONVERSATION_DIM * Math.max(0, Math.min(1, 1 - value / width))),
    },
  ];

  const endMotion = beginMotion();
  let x = 0;
  let spring: SpringDriverHandle | null = null;
  let closed = false;
  let settleFrame = 0;

  const draw = (value: number) => {
    x = Math.max(0, Math.min(width, value));
    for (const track of tracks) {
      track.element.style.setProperty(track.property, track.format(x, 0));
    }
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    spring?.cancel();
    spring = null;
    if (settleFrame) {
      window.cancelAnimationFrame(settleFrame);
      settleFrame = 0;
    }
    thread.style.removeProperty("transform");
    list.style.removeProperty("transform");
    if (dock) {
      if (priorDockTransform) dock.style.transform = priorDockTransform;
      else dock.style.removeProperty("transform");
    }
    shade.remove();
    restoreThread();
    restoreList();
    restoreContainer();
    endMotion();
    if (activeConversationSlide === handle) {
      activeConversationSlide = null;
    }
  };

  const springTo = (target: number, velocityPxPerSec: number, onComplete: () => void) => {
    spring?.cancel();
    spring = null;
    const driver = runCompositorSpring({
      tracks,
      from: x,
      to: target,
      options: {
        ...SPRING_PRESETS.routePush,
        restDelta: 2,
        restSpeed: 60,
        initialVelocity: velocityPxPerSec,
      },
      onComplete: () => {
        spring = null;
        if (closed) return;
        x = target;
        onComplete();
      },
    });
    spring = driver.getState().running ? driver : null;
  };

  draw(0);

  const handle: BackDrag & { dispose(): void } = {
    move(dx) {
      if (closed) return;
      spring?.cancel();
      spring = null;
      draw(dx);
    },
    cancel(velocityPxPerSec = 0) {
      if (closed) return;
      if (x <= 0.5) {
        cleanup();
        return;
      }
      springTo(0, velocityPxPerSec, cleanup);
    },
    commit(velocityPxPerSec, navigate) {
      if (closed) return;
      springTo(width, Math.max(0, velocityPxPerSec), () => {
        if (closed) return;
        const left = navigate();
        if (left === false) {
          springTo(0, 0, cleanup);
          return;
        }
        // Let the conversation state commit before stripping the off-screen transform.
        settleFrame = window.requestAnimationFrame(() => {
          settleFrame = 0;
          cleanup();
        });
      });
    },
    dispose: cleanup,
  };

  activeConversationSlide = handle;
  return handle;
}

/**
 * A back gesture from the edge of the screen. Follows a single-pane open
 * conversation over its list when the screen's depth-1 back layer is a
 * conversation; otherwise returns null when a sheet or screen owns Back, or
 * when no live page can be shown underneath. The caller then keeps its
 * ordinary back.
 */
export function beginBackDrag(): BackDrag | null {
  if (typeof window === "undefined" || hasBlockingOverlay()) return null;
  const pathname = normalizeStaticExportPathname(window.location.pathname);
  const searchParams = new URLSearchParams(window.location.search);
  if (hasBackLayer(pathname, searchParams)) {
    if (
      pathname === ROUTES.ONE_MESSAGES &&
      highestBackLayerDepth(pathname, searchParams) === 1
    ) {
      const layer = findConversationLayer();
      if (layer) return openConversationSlide(layer);
    }
    return null;
  }
  const action = resolveTopShellBackAction({ pathname, searchParams });
  if (!action || action.transitionMode !== "full") return null;
  const slide: PageSlide | null = openPageSlide(action.href);
  return slide && {
    move: slide.move,
    cancel: slide.cancel,
    commit: (velocity, navigate) => slide.finish(velocity, navigate),
  };
}
