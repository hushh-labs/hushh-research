"use client";

import { useEffect } from "react";
import { createPointerVelocityTracker } from "@hushh/morphy/physics/closed-form-spring";
import { dismissTopmostOverlay, hasBackLayer, registerBackLayer, unwindBackLayer } from "@/lib/navigation/back-layers";
import { beginBackDrag, hasDraggableBackLayer, type BackDrag } from "@/lib/navigation/back-stage";
import { normalizeStaticExportPathname } from "@/lib/navigation/routes";
import { navigateTopShellBack } from "@/lib/navigation/top-shell-back";
import { requestInternalAppNavigation } from "@/lib/utils/browser-navigation";
import { snapshotVaultUnlockGeneration, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

/**
 * One owner for the Android system Back gesture.
 *
 * Without a listener Capacitor calls `history.back()`, which knows nothing
 * about sheets: on the Galaxy S24 Ultra (2026-09-22) Back with a Consent
 * Center grant sheet open left Consent Center altogether, because the sheet is
 * driven by a replaced query param, not a history entry. Back now resolves in
 * this order:
 *
 *   1. an open sheet or dialog closes (topmost only), through its own Escape
 *      path, so a surface that deliberately refuses dismissal (the one-time
 *      recovery key) keeps refusing;
 *   2. a screen that owns Back (a full-screen map) handles it;
 *   3. the authored route parent handles it; at a root the app is minimised.
 *
 * Android 14 and later also report the pull itself. BackGestureForwarder.kt
 * sends it here, and when only step 3 can apply the leaving screen follows it.
 */

export { dismissTopmostOverlay } from "@/lib/navigation/back-layers";

/** Compatibility entrypoint for the immersive map, now shared with shell Back. */
export function pushAndroidBackHandler(handler: () => void): () => void {
  return registerBackLayer({ pathname: window.location.pathname, depth: 100, back: () => { handler(); return true; } });
}

export function resolveAndroidBack(
  _canGoBack: boolean,
  actions: { navigateParent: () => boolean; minimize: () => void },
  doc: Document = document,
): "overlay" | "screen" | "parent" | "minimize" {
  if (dismissTopmostOverlay(doc)) return "overlay";
  if (unwindBackLayer(window.location.pathname, new URLSearchParams(window.location.search))) return "screen";
  if (actions.navigateParent()) return "parent";
  actions.minimize();
  return "minimize";
}

/** Sent by BackGestureForwarder.kt. `preventDefault` tells it the page took the gesture. */
const NATIVE_BACK_EVENT = "hushh-native-back";

type NativeBackDetail = {
  phase: "start" | "progress" | "cancel" | "commit";
  /** The system's own eased progress, 0 to 1, and when it was reported. */
  progress: number;
  progressAt: number;
  /** When this message was sent, on the same clock. */
  at: number;
};

const OPEN_OVERLAY = '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]';

function currentPage(): string {
  return `${window.location.pathname}${window.location.search}`;
}

/** An open sheet or a screen that owns Back (unless it exposes a draggable layer): the page itself must stay still. */
function isBackOwnedAbovePage(): boolean {
  if (document.querySelector(OPEN_OVERLAY) !== null) return true;
  const pathname = window.location.pathname;
  const searchParams = new URLSearchParams(window.location.search);
  return hasBackLayer(pathname, searchParams) && !hasDraggableBackLayer(pathname, searchParams);
}

/**
 * Maps one system gesture at a time onto a drag of the leaving screen. Without a
 * drag, a finished gesture is an ordinary Back: `completeBack` decides.
 */
function createNativeBackGesture(completeBack: (motion?: "done") => ReturnType<typeof resolveAndroidBack>) {
  let active: { drag: BackDrag; page: string; draggableLayer: boolean } | null = null;
  const velocity = createPointerVelocityTracker();

  const take = () => { const current = active; active = null; return current; };
  const abandon = () => take()?.drag.cancel(0);
  const follow = ({ progress, progressAt }: NativeBackDetail) => {
    const dx = Math.max(0, Math.min(1, progress)) * window.innerWidth;
    velocity.push(dx, progressAt);
    active?.drag.move(dx);
  };

  return {
    /** The page the gesture began on is gone or hidden. */
    abandon,
    start({ progressAt }: NativeBackDetail) {
      abandon();
      const draggableLayer = hasDraggableBackLayer(
        window.location.pathname,
        new URLSearchParams(window.location.search),
      );
      const drag = isBackOwnedAbovePage() ? null : beginBackDrag();
      if (!drag) return;
      active = { drag, page: currentPage(), draggableLayer };
      velocity.reset(0, progressAt);
    },
    progress(detail: NativeBackDetail) {
      if (active) follow(detail);
    },
    cancel({ at }: NativeBackDetail) {
      take()?.drag.cancel(velocity.velocityPxPerSec(at));
    },
    /** No detail when the Capacitor App plugin reports it. */
    commit(detail?: NativeBackDetail) {
      // A sheet that opened, or a route that changed, during the pull owns Back now.
      if (active && (active.page !== currentPage() || isBackOwnedAbovePage())) abandon();
      if (active && detail) follow(detail);
      const current = take();
      if (!current) {
        completeBack();
        return;
      }
      let completed = false;
      current.drag.commit(detail ? Math.max(0, velocity.velocityPxPerSec(detail.at)) : 0, () => {
        if (completed) return false;
        completed = true;
        // The page or conversation layer has left, so do not animate again. False puts it back.
        const outcome = completeBack("done");
        return outcome === "parent" || (current.draggableLayer && outcome === "screen");
      });
    },
  };
}

/** Mounted once, in the app providers. Inert on the web and on iOS. */
export function useAndroidBack(): void {
  useEffect(() => {
    let disposed = false;
    const cleanups: Array<() => void> = [];

    void (async () => {
      const { Capacitor } = await import("@capacitor/core");
      if (disposed || Capacitor.getPlatform() !== "android") return;
      const { App } = await import("@capacitor/app");
      if (disposed) return;
      const gesture = createNativeBackGesture(motion => resolveAndroidBack(false, {
        navigateParent: () => navigateTopShellBack({
          // Packaged pages can carry a trailing slash. The drag resolved the same page without it.
          pathname: normalizeStaticExportPathname(window.location.pathname),
          searchParams: new URLSearchParams(window.location.search),
          motion: motion ?? "slide",
          navigate: action => { requestInternalAppNavigation({ href: action.href, replace: action.mode === "replace", scroll: false, source: "native_back", transitionMode: action.transitionMode }); },
        }),
        minimize: () => void App.minimizeApp(),
      }));

      const onNativeBack = (event: Event) => {
        const { detail } = event as CustomEvent<NativeBackDetail>;
        event.preventDefault();
        gesture[detail.phase](detail);
      };
      const onVisibility = () => { if (document.hidden) gesture.abandon(); };
      let unlockGeneration = snapshotVaultUnlockGeneration();
      const onVaultSession = () => {
        // A silent token renewal keeps the generation, and the screen.
        if (snapshotVaultUnlockGeneration() === unlockGeneration) return;
        unlockGeneration = snapshotVaultUnlockGeneration();
        gesture.abandon();
      };
      window.addEventListener(NATIVE_BACK_EVENT, onNativeBack);
      document.addEventListener("visibilitychange", onVisibility);
      cleanups.push(
        () => window.removeEventListener(NATIVE_BACK_EVENT, onNativeBack),
        () => document.removeEventListener("visibilitychange", onVisibility),
        subscribeVaultSessionEpoch(onVaultSession),
        gesture.abandon,
      );

      // Reached only when the page did not claim the gesture, so never twice.
      const handle = await App.addListener("backButton", () => gesture.commit());
      if (disposed) {
        void handle.remove();
        return;
      }
      cleanups.push(() => void handle.remove());
    })();

    return () => {
      disposed = true;
      cleanups.forEach(cleanup => cleanup());
    };
  }, []);
}
