"use client";

import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react";

import {
  AGENT_WAKE_MESSAGES,
  BOOT_RETRY_LABEL,
  BOOT_STUCK_TEXT,
  BOOT_TITLE,
  BOOT_WAKE_ROTATE_INTERVAL_MS,
  createShuffledWakeOrder,
  isBootSurfaceShown,
  type BootPhase,
  type BootStage,
} from "@/lib/boot/boot-sequence";
import { usePathname } from "next/navigation";

import {
  markBootRouteCommitted,
  startBootSurface,
  useBootSurfaceState,
} from "@/lib/boot/boot-surface-store";
import { HushhMark } from "@/lib/morphy-ux/ui/hushh-mark";

/**
 * The one boot surface.
 *
 * Mounted once in the root layout, outside every guard and every Suspense
 * boundary, so it is in the static HTML of every route and is never
 * unmounted. Guards hold stages on it (see `lib/boot/boot-surface-store.ts`);
 * it keeps one steady title and exits once, into whatever the guards
 * resolved to: the app, the vault unlock, phone verification, or a recovery
 * screen.
 *
 * Geometry: the mark is centred on the viewport, exactly where the iOS launch
 * screen draws it (`Splash.imageset`: a centred Hussh mark whose height is 202/2732 of
 * the screen under aspect-fill), so the native splash hands over with no
 * visible change. The text block hangs below the mark at a fixed offset; a
 * longer or wider line grows downward and can never move the mark.
 *
 * Motion is transform and opacity only: a two-ring halo and a matching
 * breath on the mark (one 2.4 s heartbeat), a 150 ms critically damped
 * spring for the title, and a 150 ms exit fade (lengthened, never
 * blocking, when the minimum visible time is not yet met). Reduced motion
 * keeps the opacity changes and drops every transform and loop.
 */

const BOOT_SURFACE_TEST_ID = "boot-surface";

function reload(): void {
  window.location.reload();
}

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

/**
 * Cycles smoothly through a freshly shuffled deck of witty hussh wake lines.
 * Static HTML stays deterministic on BOOT_TITLE for hydration safety, then the
 * client immediately draws a randomized witty line before first paint and
 * pulls without replacement across rotations and wake episodes (never snapping
 * back to BOOT_TITLE while exiting or paused).
 */
export function useRotatingWakeMessage(active: boolean): string {
  const [index, setIndex] = useState(0);
  const deckRef = useRef<number[]>([]);
  const cursorRef = useRef(0);
  const lastShownRef = useRef<number | undefined>(undefined);

  useIsomorphicLayoutEffect(() => {
    if (!active) {
      return;
    }
    const drawNext = (): number => {
      if (AGENT_WAKE_MESSAGES.length <= 1) return 0;
      if (cursorRef.current >= deckRef.current.length) {
        deckRef.current = createShuffledWakeOrder(
          AGENT_WAKE_MESSAGES.length,
          lastShownRef.current,
        );
        cursorRef.current = 0;
      }
      const next = deckRef.current[cursorRef.current] ?? 0;
      cursorRef.current += 1;
      lastShownRef.current = next;
      return next;
    };

    // Start each active wake episode directly on a freshly shuffled witty line.
    deckRef.current = createShuffledWakeOrder(
      AGENT_WAKE_MESSAGES.length,
      lastShownRef.current,
    );
    cursorRef.current = 0;
    setIndex(drawNext());

    let cancelled = false;
    let timerId: number | undefined;
    const scheduleNext = (delayMs: number) => {
      timerId = window.setTimeout(() => {
        if (cancelled) return;
        setIndex(drawNext());
        scheduleNext(BOOT_WAKE_ROTATE_INTERVAL_MS);
      }, delayMs);
    };
    scheduleNext(BOOT_WAKE_ROTATE_INTERVAL_MS);

    return () => {
      cancelled = true;
      if (timerId !== undefined) window.clearTimeout(timerId);
    };
  }, [active]);

  return AGENT_WAKE_MESSAGES[index] ?? BOOT_TITLE;
}

export type BootSceneProps = {
  stage: BootStage | null;
  stuck?: boolean;
  offline?: boolean;
  active?: boolean;
  onRetry?: () => void;
  /** Render in flow (inside the session privacy gate) instead of filling the fixed surface. */
  contained?: boolean;
};

/**
 * The surface's contents: mark, breathing blue/accent waves, unified frosted
 * status capsule (text only, zero leading dot), and recovery when stuck.
 */
export function BootScene({
  stage,
  stuck = false,
  active = true,
  onRetry = reload,
  contained = false,
}: BootSceneProps) {
  const titleId = useId();
  // Keep rotating witty wake messages continuously while active so long microVM
  // cold wakes never freeze mid-flight even when the optional Retry button appears.
  const wakeMessage = useRotatingWakeMessage(active);
  const [displayMessage, setDisplayMessage] = useState(wakeMessage);
  const [messageVisible, setMessageVisible] = useState(true);
  const hasSnappedInitialRef = useRef(false);

  useIsomorphicLayoutEffect(() => {
    if (!active) {
      hasSnappedInitialRef.current = false;
      setMessageVisible(true);
      return;
    }
    if (wakeMessage === displayMessage) {
      setMessageVisible(true);
      return;
    }
    // Snap the first randomized witty line before paint (no 110ms fade blink
    // away from the deterministic SSR placeholder).
    if (!hasSnappedInitialRef.current) {
      hasSnappedInitialRef.current = true;
      setDisplayMessage(wakeMessage);
      setMessageVisible(true);
      return;
    }
    setMessageVisible(false);
    const timer = window.setTimeout(() => {
      setDisplayMessage(wakeMessage);
      setMessageVisible(true);
    }, 110);
    return () => window.clearTimeout(timer);
  }, [active, wakeMessage, displayMessage]);

  return (
    <section
      aria-labelledby={titleId}
      aria-busy={!stuck}
      className="boot-scene"
      data-boot-contained={contained ? "" : undefined}
      data-boot-stage={stage ?? ""}
      data-boot-stuck={stuck ? "true" : "false"}
    >
      <div className="boot-mark" data-boot-mark="" aria-hidden="true">
        <span className="boot-mark-ring" />
        <span className="boot-mark-ring boot-mark-ring-late" />
        <HushhMark className="boot-mark-glyph" priority />
      </div>
      <div className="boot-copy" data-boot-copy="">
        <div
          className="boot-status-pill"
          data-boot-status-pill=""
        >
          <p
            id={titleId}
            className={`boot-title transition-opacity duration-150 motion-reduce:transition-none ${messageVisible ? "opacity-100" : "opacity-0"}`}
            data-boot-title=""
            suppressHydrationWarning
          >
            {displayMessage}
          </p>
        </div>
        <p
          className="sr-only"
          role="status"
          aria-live="polite"
          aria-atomic="true"
          suppressHydrationWarning
        >
          {stuck ? displayMessage : wakeMessage}
        </p>
        {stuck ? (
          <div className="boot-stuck" data-boot-stuck-panel="">
            <p className="boot-stuck-text">{BOOT_STUCK_TEXT}</p>
            <button
              type="button"
              className="boot-retry min-h-11 rounded-full bg-foreground px-6 text-sm font-semibold text-background"
              onClick={onRetry}
            >
              {BOOT_RETRY_LABEL}
            </button>
          </div>
        ) : null}
      </div>
    </section>
  );
}

/**
 * The persistent surface. One instance, in `app/layout.tsx`.
 */
export function BootSurface() {
  const state = useBootSurfaceState();
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const [exitGlide, setExitGlide] = useState<{
    dx: number;
    dy: number;
    scale: number;
    toChat: boolean;
  } | null>(null);

  useLayoutEffect(() => {
    startBootSurface();
  }, []);

  const shown = isBootSurfaceShown(state.phase);
  const phase: BootPhase = state.phase;

  useIsomorphicLayoutEffect(() => {
    if (phase !== "exiting") {
      if (phase === "idle") {
        setExitGlide(null);
        if (typeof document !== "undefined") {
          document.documentElement.removeAttribute("data-boot-guest-entry");
          document.documentElement.removeAttribute("data-boot-returning-entry");
        }
      }
      return;
    }
    if (typeof window === "undefined") return;
    const chatTile = document.querySelector<HTMLElement>(
      '[data-agent-chat-brand-tile]',
    );
    if (!chatTile) {
      setExitGlide({ dx: 0, dy: -16, scale: 1.04, toChat: false });
      return;
    }
    const rect = chatTile.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      setExitGlide({ dx: 0, dy: -16, scale: 1.04, toChat: false });
      return;
    }
    const centerX = window.innerWidth / 2;
    const centerY = window.innerHeight / 2;
    const targetCenterX = rect.left + rect.width / 2;
    const targetCenterY = rect.top + rect.height / 2;
    const dx = Math.round(targetCenterX - centerX);
    const dy = Math.round(targetCenterY - centerY);
    const scale = Math.max(0.42, Math.min(1.12, rect.width / 96));
    setExitGlide({ dx, dy, scale, toChat: true });
  }, [phase]);

  return (
    <div
      ref={surfaceRef}
      className="boot-surface z-(--z-boot)"
      data-testid={BOOT_SURFACE_TEST_ID}
      data-boot-surface=""
      data-boot-phase={phase}
      data-boot-origin={state.launch ? "launch" : "app"}
      data-boot-glide={exitGlide?.toChat ? "chat" : undefined}
      // Present in every route's static HTML; never a search snippet.
      data-nosnippet=""
      aria-hidden={shown ? undefined : true}
      inert={!shown}
      style={
        {
          "--boot-exit-duration": `${state.exitDuration}ms`,
          "--boot-exit-dx": `${exitGlide?.dx ?? 0}px`,
          "--boot-exit-dy": `${exitGlide?.dy ?? -16}px`,
          "--boot-exit-scale": String(exitGlide?.scale ?? 1.04),
        } as CSSProperties
      }
      suppressHydrationWarning
    >
      <BootScene
        stage={state.stage}
        stuck={state.stuck}
        active={shown}
      />
    </div>
  );
}

/**
 * Rendered once inside the app shell, beside the route tree. Its first layout
 * effect is the proof that the route has committed, so an empty claim set
 * after it means "nothing to wait for" rather than "guards not mounted yet".
 * Each later path change ends the holds a redirecting guard left behind.
 */
export function BootRouteCommitted() {
  const pathname = usePathname();
  useLayoutEffect(() => {
    markBootRouteCommitted(pathname);
  }, [pathname]);
  return null;
}
