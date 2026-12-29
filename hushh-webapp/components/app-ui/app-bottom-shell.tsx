"use client";

import {
  memo,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { AgentBar } from "@/components/agent/agent-bar";
import { AgentDockVoiceBoundary } from "@/components/agent/agent-dock";
import { NativeAgentDock } from "@/components/agent/native-agent-dock";
import { useNativeDockFrame } from "@/components/agent/native-dock-port";
import {
  BOTTOM_CHROME_COLUMN_CLASSNAME,
  BOTTOM_CHROME_INSET_CLASSNAME,
} from "@/components/app-ui/bottom-chrome-column";
import { AmbientChromeMask } from "@/components/app-ui/ambient-chrome-mask";
import { useAgentVoiceState } from "@/lib/agent/agent-voice-state";
import { useOptionalLocationCommand } from "@/components/agent/location-command-provider";
import { useSessionChromeSuppressed } from "@/lib/auth/use-session-chrome-suppression";
import { Navbar } from "@/components/navbar";
import {
  bottomChromeScrollTravel,
  setKaiBottomChromePointerLock,
  snapKaiBottomChromeVisible,
} from "@/lib/navigation/finance-bottom-chrome-visibility";
import { useNativeNavigationBottomInset } from "@/lib/capacitor/native-navigation";
import { useNativePresentationRegions } from "@/lib/capacitor/native-presentation-regions";

export type BottomShellModel = {
  navigationHidden: boolean;
  /** Chat owns this same bar as its composer, including active voice controls. */
  agentBarHidden?: boolean;
  /** Retained Chat pane scopes its own bottom-shell clearance locally so <html> never mutates on tab switches. */
  retainedChatHeightScoped?: boolean;
  /** Messages reserves the complete centered dock above its lists and transcript. */
  includeComposerHeight?: boolean;
  /** Hides the idle voice launcher while keeping bottom navigation visible. */
  voiceSlotSuppressed?: boolean;
  /** An immersive route owns the full viewport and has no persistent chrome. */
  hidden?: boolean;
};

// The stack rides the scroll progress only. It used to add a keyboard lift
// (-1 * --kb-height) too, but the shell is hidden on every route while the
// keyboard is up (html.kb-open fades it), so the lift only produced a ghost
// of the navigation jumping to above the keyboard for the frames of the fade,
// over the spot the chat composer was rising into. It fades where it stands.
const BOTTOM_SCROLL_TRANSFORM =
  "translate3d(0, calc(var(--bottom-chrome-progress, 0) * var(--bottom-nav-travel, 0px)), 0)";

// Extra GPU slide + opacity ramp scoped strictly to the navigation pill slot so
// when the composer parks gently at the bottom safe area (progress = 1), 0px of
// the white bottom navigation pill, border, or shadow peeks inside the safe-area
// inset padding (`pb-[max(0.75rem,var(--app-safe-area-bottom-effective))]`).
const BOTTOM_NAV_SLOT_TRANSFORM =
  "translate3d(0, calc(var(--bottom-chrome-progress, 0) * (max(0.75rem, var(--app-safe-area-bottom-effective, 0px)) + 20px)), 0)";
const BOTTOM_NAV_SLOT_OPACITY =
  "clamp(0, calc(1 - var(--bottom-chrome-progress, 0) * 1.45), 1)";

function isComposerOrEditableShellTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      '[data-agent-dock-surface="text"], [data-agent-dock-composer], [data-agent-chat-composer-form], textarea, input, select, [contenteditable="true"], [contenteditable=""]',
    ),
  );
}

function reservesComposerSeparately(model: BottomShellModel) {
  return Boolean(model.agentBarHidden && !model.includeComposerHeight && !model.retainedChatHeightScoped);
}

/**
 * Chat keeps its own bottom clearance, so a message box that gains or loses a
 * row must not write on <html>: that restyles the whole page, on every new row
 * and at both ends of a reply. Only the notices need the exact height.
 */
function chatOwnsItsClearance(model: BottomShellModel) {
  return Boolean(model.agentBarHidden && !model.includeComposerHeight && model.retainedChatHeightScoped);
}

/** Shared persistent bottom chrome: separate voice and navigation bars. */
export const AppBottomShell = memo(function AppBottomShell({ model }: { model: BottomShellModel }) {
  const command = useOptionalLocationCommand();
  const nativeBottomInset = useNativeNavigationBottomInset();
  const nativeDock = useNativeDockFrame();
  const voiceActive = useAgentVoiceState((state) => state.active);
  const sessionSuppressed = useSessionChromeSuppressed();
  const hidden = sessionSuppressed || (model.hidden && !command?.active && !voiceActive);
  const suppressVoiceSlot = Boolean(model.voiceSlotSuppressed) && !command?.active && !voiceActive;
  // The owner remains mounted above routes; Chat presents its active control
  // in the composer slot, not a second overlapping shell launcher.
  const shellRef = useRef<HTMLDivElement | null>(null);
  useNativePresentationRegions(shellRef, !hidden);
  const agentSlotRef = useRef<HTMLDivElement | null>(null);
  const navigationSlotRef = useRef<HTMLDivElement | null>(null);
  // Cached shell/slot geometry updated strictly by ResizeObserver or initial
  // mount so bottom-tab switches compute derived clearances without forcing a
  // synchronous getBoundingClientRect() layout reflow on the tap commit frame.
  const measuredGeometryRef = useRef<{
    shellHeight: number;
    measuredAgentHeight: number;
    navigationHeight: number;
  } | null>(null);
  // AgentBar reads client-only auth and location-command state. Rendering its
  // markup only after the first client commit keeps the server and hydration
  // trees identical while preserving the shared shell slot.
  const [agentBarMounted, setAgentBarMounted] = useState(false);

  useLayoutEffect(() => {
    setAgentBarMounted(true);
  }, []);

  const modelRef = useRef(model);
  useLayoutEffect(() => {
    modelRef.current = model;
  }, [model]);
  const subtractAgentHeight = reservesComposerSeparately(model);
  const keepsPageHeight = chatOwnsItsClearance(model);
  const applyHeightRef = useRef<(() => void) | null>(null);
  const scheduleRemeasureRef = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    if (hidden) {
      applyHeightRef.current = null;
      scheduleRemeasureRef.current = null;
      measuredGeometryRef.current = null;
      const root = document.documentElement;
      if (root.style.getPropertyValue("--app-bottom-shell-height") !== "0px") {
        root.style.setProperty("--app-bottom-shell-height", "0px");
      }
      document.querySelector<HTMLElement>("[data-notice-frame]")?.style.removeProperty("--app-bottom-shell-height");
      if (
        shellRef.current &&
        shellRef.current.style.getPropertyValue("--app-bottom-shell-visual-height") !== "0px"
      ) {
        shellRef.current.style.setProperty("--app-bottom-shell-visual-height", "0px");
      }
      if (root.style.getPropertyValue("--bottom-nav-travel") !== "0px") {
        root.style.setProperty("--bottom-nav-travel", "0px");
      }
      if (root.style.getPropertyValue("--bottom-chrome-hide-distance") !== "0px") {
        root.style.setProperty("--bottom-chrome-hide-distance", "0px");
      }
      return;
    }
    const shell = shellRef.current;
    if (!shell) return;
    const root = document.documentElement;
    let measureRaf = 0;

    const applyPublishedHeight = () => {
      const geom = measuredGeometryRef.current;
      if (!geom) return;
      const activeModel = modelRef.current;
      const { shellHeight, measuredAgentHeight, navigationHeight } = geom;
      // Chat reserves the composer separately. Publishing its height twice
      // creates a feedback loop between transcript padding and shell layout.
      const agentHeight = reservesComposerSeparately(activeModel) ? measuredAgentHeight : 0;
      const height = `${Math.ceil(shellHeight - agentHeight)}px`;
      // Always publish the full measured stack height (bottom bar + Agent Bar / composer)
      // so the mirrored bottom dissolve mask tracks the live chrome without altering route padding.
      const visualHeight = `${Math.ceil(shellHeight)}px`;
      const navCollapsedByKeyboard =
        navigationHeight === 0 && root.classList.contains("kb-open");
      // Keep the hide transform clear of the navigation pill's outer border.
      const navigationTravel = `${bottomChromeScrollTravel(navigationHeight)}px`;
      // Keyboard lift reserves navigation and outer insets, never the input.
      const keyboardReservation = `${Math.ceil(shellHeight - measuredAgentHeight)}px`;
      // Complete every geometry read before publishing values that change
      // route padding. A second shell read after the first root write forced
      // the incoming route to resolve style synchronously.
      if (
        !navCollapsedByKeyboard &&
        shell.style.getPropertyValue("--app-bottom-shell-keyboard-reservation") !== keyboardReservation
      ) {
        shell.style.setProperty("--app-bottom-shell-keyboard-reservation", keyboardReservation);
      }
      const published = root.style.getPropertyValue("--app-bottom-shell-height");
      const keepPage = chatOwnsItsClearance(activeModel) && Boolean(published) && published !== "0px";
      if (!keepPage && published !== height) {
        root.style.setProperty("--app-bottom-shell-height", height);
      }
      const notices = document.querySelector<HTMLElement>("[data-notice-frame]");
      if (notices && notices.style.getPropertyValue("--app-bottom-shell-height") !== height) {
        notices.style.setProperty("--app-bottom-shell-height", height);
      }
      if (shell.style.getPropertyValue("--app-bottom-shell-visual-height") !== visualHeight) {
        shell.style.setProperty("--app-bottom-shell-visual-height", visualHeight);
      }
      if (
        !navCollapsedByKeyboard &&
        root.style.getPropertyValue("--bottom-nav-travel") !== navigationTravel
      ) {
        root.style.setProperty("--bottom-nav-travel", navigationTravel);
      }
      if (
        !navCollapsedByKeyboard &&
        root.style.getPropertyValue("--bottom-chrome-hide-distance") !== navigationTravel
      ) {
        root.style.setProperty("--bottom-chrome-hide-distance", navigationTravel);
      }
      const fullHeight = `calc(${height} + var(--bottom-chrome-fade-overscan))`;
      if (!keepPage && root.style.getPropertyValue("--bottom-chrome-full-height") !== fullHeight) {
        root.style.setProperty(
          "--bottom-chrome-full-height",
          fullHeight,
        );
      }
    };

    const measureAndPublish = (entries?: ResizeObserverEntry[]) => {
      const prev = measuredGeometryRef.current;
      let shellHeight = prev?.shellHeight ?? 0;
      let measuredAgentHeight = prev?.measuredAgentHeight ?? 0;
      let navigationHeight = prev?.navigationHeight ?? 0;

      if (entries && entries.length > 0 && prev) {
        for (let i = 0; i < entries.length; i += 1) {
          const entry = entries[i]!;
          const boxHeight =
            entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
          if (entry.target === shell) {
            shellHeight = boxHeight;
          } else if (entry.target === agentSlotRef.current) {
            measuredAgentHeight = boxHeight;
          } else if (entry.target === navigationSlotRef.current) {
            navigationHeight = Math.ceil(boxHeight);
          }
        }
        if (!agentSlotRef.current) {
          measuredAgentHeight = 0;
        }
        if (!navigationSlotRef.current) {
          navigationHeight = 0;
        }
      } else {
        const agentSlot =
          agentSlotRef.current ??
          shell.querySelector<HTMLElement>("[data-bottom-shell-agent-slot]");
        measuredAgentHeight = agentSlot?.getBoundingClientRect().height ?? 0;
        shellHeight = shell.getBoundingClientRect().height;
        navigationHeight = navigationSlotRef.current
          ? Math.ceil(navigationSlotRef.current.getBoundingClientRect().height)
          : 0;
      }

      const nextGeom = { shellHeight, measuredAgentHeight, navigationHeight };
      const unchanged =
        prev !== null &&
        Math.abs(prev.shellHeight - nextGeom.shellHeight) < 0.5 &&
        Math.abs(prev.measuredAgentHeight - nextGeom.measuredAgentHeight) < 0.5 &&
        prev.navigationHeight === nextGeom.navigationHeight;
      measuredGeometryRef.current = nextGeom;
      if (!unchanged || !prev) {
        applyPublishedHeight();
      }
    };

    const scheduleRemeasure = () => {
      if (measureRaf) return;
      measureRaf = window.requestAnimationFrame(() => {
        measureRaf = 0;
        measureAndPublish();
      });
    };

    applyHeightRef.current = applyPublishedHeight;
    scheduleRemeasureRef.current = scheduleRemeasure;
    measureAndPublish();
    const observer = new ResizeObserver((entries) => {
      measureAndPublish(entries);
    });
    observer.observe(shell);
    if (agentSlotRef.current) observer.observe(agentSlotRef.current);
    if (navigationSlotRef.current) observer.observe(navigationSlotRef.current);

    let cleanupActivePointer: (() => void) | null = null;
    const onNativePointerDownCapture = () => {
      cleanupActivePointer?.();
      const inlineProgress = shell.style.getPropertyValue("--bottom-chrome-progress").trim();
      const progress =
        inlineProgress ||
        getComputedStyle(shell).getPropertyValue("--bottom-chrome-progress").trim();
      shell.style.setProperty("--bottom-shell-pressed-progress", progress || "0");
      shell.dataset.shellPointerPressed = "true";
      setKaiBottomChromePointerLock(true);
      const release = () => {
        cleanupActivePointer = null;
        delete shell.dataset.shellPointerPressed;
        setKaiBottomChromePointerLock(false);
        window.removeEventListener("pointerup", release, true);
        window.removeEventListener("pointercancel", release, true);
        window.removeEventListener("blur", release);
      };
      cleanupActivePointer = release;
      window.addEventListener("pointerup", release, true);
      window.addEventListener("pointercancel", release, true);
      window.addEventListener("blur", release);
    };
    shell.addEventListener("pointerdown", onNativePointerDownCapture, {
      capture: true,
      passive: true,
    });
    const onNativeClickCapture = (event: MouseEvent) => {
      if (modelRef.current.navigationHidden || isComposerOrEditableShellTarget(event.target)) {
        return;
      }
      snapKaiBottomChromeVisible();
    };
    shell.addEventListener("click", onNativeClickCapture, true);

    return () => {
      if (measureRaf) {
        window.cancelAnimationFrame(measureRaf);
        measureRaf = 0;
      }
      applyHeightRef.current = null;
      scheduleRemeasureRef.current = null;
      observer.disconnect();
      shell.removeEventListener("pointerdown", onNativePointerDownCapture, true);
      shell.removeEventListener("click", onNativeClickCapture, true);
      cleanupActivePointer?.();
    };
  }, [hidden]);

  // Apply cached clearance math synchronously on tab switch without forcing a
  // getBoundingClientRect() layout reflow during the tap commit frame.
  useLayoutEffect(() => {
    applyHeightRef.current?.();
  }, [subtractAgentHeight, keepsPageHeight]);

  // Only remeasure when the voice slot mounts/unmounts, coalesced on rAF.
  useLayoutEffect(() => {
    scheduleRemeasureRef.current?.();
  }, [suppressVoiceSlot]);

  return (
    <>
      <NativeAgentDock enabled={!hidden} />
      {/* The fixed wrapper keeps its original hit box while the chrome
          inside it rides the scroll transform. Let taps pass through that
          empty area to content (especially Chat's composer); the actual nav
          controls opt back into pointer events in Navbar. */}
      {!hidden && <div
        ref={shellRef}
        onPointerDownCapture={() => setKaiBottomChromePointerLock(true)}
        style={nativeBottomInset === null ? undefined : { paddingBottom: nativeBottomInset }}
        data-app-bottom-shell
        data-agent-dock-chat={(model.agentBarHidden && !model.includeComposerHeight) || undefined}
        data-native-agent-dock={nativeDock?.owned || undefined}
        data-messages-dock={model.includeComposerHeight || undefined}
        data-command-active={command?.active || (command && command.view.phase !== "idle") || undefined}
        data-ui-role="bottom-shell"
        data-bottom-shell-navigation-hidden={
          model.navigationHidden || undefined
        }
        data-ambient-chrome-ignore
        data-bottom-chrome-progress-consumer=""
        className={`pointer-events-none fixed inset-x-0 bottom-0 z-[118] ${BOTTOM_CHROME_INSET_CLASSNAME} pb-[max(0.5rem,var(--app-safe-area-bottom-effective))]`}
      >
        {/* Shared edge dissolve anchored beneath the floating bottom chrome. */}
        <div
          aria-hidden
          data-testid="bottom-app-shell-mask-frame"
          className="pointer-events-none absolute inset-x-0 bottom-0 z-0 overflow-visible"
          style={{
            height: "var(--app-bottom-shell-visual-height, var(--app-bottom-shell-height, 0px))",
          }}
        >
          <AmbientChromeMask edge="bottom" className="h-full w-full" />
        </div>
        {/* The one column both bars fill. Neither bar sets its own width. */}
        <div
          data-bottom-shell-motion-stack
          className={`relative z-10 mx-auto flex ${BOTTOM_CHROME_COLUMN_CLASSNAME} flex-col items-center gap-1 transform-gpu will-change-transform [backface-visibility:hidden] [contain:layout_style] [[data-bottom-chrome-settling="true"]_&]:transition-transform motion-reduce:transition-none active:[--bottom-chrome-progress:var(--bottom-shell-pressed-progress)] data-[shell-pointer-pressed=true]:[--bottom-chrome-progress:var(--bottom-shell-pressed-progress)]`}
          style={{
            transform: model.navigationHidden
              ? undefined
              : BOTTOM_SCROLL_TRANSFORM,
          }}
        >
            {!suppressVoiceSlot ? (
            <div
              ref={agentSlotRef}
              data-bottom-shell-agent-slot
              className="flex w-full justify-center"
              style={agentBarMounted ? undefined : { minHeight: 48 }}
            >
              {agentBarMounted ? (
                <AgentDockVoiceBoundary expectsComposer={Boolean(model.agentBarHidden)}>
                  <AgentBar layout="slot" />
                </AgentDockVoiceBoundary>
              ) : null}
            </div>
            ) : null}
          <div
            ref={navigationSlotRef}
            data-bottom-shell-navigation-slot
            className='flex w-full justify-center transform-gpu will-change-[transform,opacity] [backface-visibility:hidden] [[data-bottom-chrome-hidden="true"]_&]:invisible [[data-bottom-chrome-hidden="true"]_&]:pointer-events-none [[data-bottom-chrome-settling="true"]_&]:transition-[transform,opacity] motion-reduce:transition-none'
            style={
              model.navigationHidden
                ? undefined
                : {
                    transform: BOTTOM_NAV_SLOT_TRANSFORM,
                    opacity: BOTTOM_NAV_SLOT_OPACITY,
                  }
            }
          >
            <Navbar
              shellNavigationHidden={model.navigationHidden}
              layout="slot"
            />
          </div>
        </div>
      </div>}
    </>
  );
});
