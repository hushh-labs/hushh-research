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
import { useNativeDockPorts } from "@/components/agent/native-dock-port";
import {
  BOTTOM_CHROME_COLUMN_CLASSNAME,
  BOTTOM_CHROME_INSET_CLASSNAME,
} from "@/components/app-ui/bottom-chrome-column";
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

/** Shared persistent bottom chrome: separate voice and navigation bars. */
export const AppBottomShell = memo(function AppBottomShell({ model }: { model: BottomShellModel }) {
  const command = useOptionalLocationCommand();
  const nativeBottomInset = useNativeNavigationBottomInset();
  const nativeDock = useNativeDockPorts();
  const voiceActive = useAgentVoiceState((state) => state.active);
  const sessionSuppressed = useSessionChromeSuppressed();
  const hidden = sessionSuppressed || (model.hidden && !command?.active && !voiceActive);
  const suppressVoiceSlot = Boolean(model.voiceSlotSuppressed) && !command?.active && !voiceActive;
  // The owner remains mounted above routes; Chat presents its active control
  // in the composer slot, not a second overlapping shell launcher.
  const shellRef = useRef<HTMLDivElement | null>(null);
  useNativePresentationRegions(shellRef, !hidden);
  const navigationSlotRef = useRef<HTMLDivElement | null>(null);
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
  });
  const publishHeightRef = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    if (hidden) {
      publishHeightRef.current = null;
      const root = document.documentElement;
      if (root.style.getPropertyValue("--app-bottom-shell-height") !== "0px") {
        root.style.setProperty("--app-bottom-shell-height", "0px");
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
    const publishHeight = () => {
      const activeModel = modelRef.current;
      // Chat reserves the composer separately. Publishing its height twice
      // creates a feedback loop between transcript padding and shell layout.
      const measuredAgentHeight = shell.querySelector("[data-bottom-shell-agent-slot]")?.getBoundingClientRect().height ?? 0;
      const shellHeight = shell.getBoundingClientRect().height;
      const agentHeight =
        activeModel.agentBarHidden &&
        !activeModel.includeComposerHeight &&
        !activeModel.retainedChatHeightScoped
          ? measuredAgentHeight
          : 0;
      const height = `${Math.ceil(shellHeight - agentHeight)}px`;
      const navigationHeight = navigationSlotRef.current
        ? Math.ceil(navigationSlotRef.current.getBoundingClientRect().height)
        : 0;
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
      if (root.style.getPropertyValue("--app-bottom-shell-height") !== height) {
        root.style.setProperty("--app-bottom-shell-height", height);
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
      if (root.style.getPropertyValue("--bottom-chrome-full-height") !== fullHeight) {
        root.style.setProperty(
          "--bottom-chrome-full-height",
          fullHeight,
        );
      }
    };
    publishHeightRef.current = publishHeight;
    publishHeight();
    const observer = new ResizeObserver(publishHeight);
    observer.observe(shell);
    if (navigationSlotRef.current) observer.observe(navigationSlotRef.current);

    let cleanupActivePointer: (() => void) | null = null;
    const onNativePointerDownCapture = () => {
      cleanupActivePointer?.();
      const progress = getComputedStyle(shell).getPropertyValue("--bottom-chrome-progress");
      shell.style.setProperty("--bottom-shell-pressed-progress", progress.trim() || "0");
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
      publishHeightRef.current = null;
      observer.disconnect();
      shell.removeEventListener("pointerdown", onNativePointerDownCapture, true);
      shell.removeEventListener("click", onNativeClickCapture, true);
      cleanupActivePointer?.();
    };
  }, [hidden]);

  useLayoutEffect(() => {
    publishHeightRef.current?.();
  }, [
    model.agentBarHidden,
    model.includeComposerHeight,
    model.retainedChatHeightScoped,
    suppressVoiceSlot,
  ]);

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
        {/* The one column both bars fill. Neither bar sets its own width. */}
        <div
          data-bottom-shell-motion-stack
          className={`mx-auto flex ${BOTTOM_CHROME_COLUMN_CLASSNAME} flex-col items-center gap-1 transform-gpu will-change-transform [backface-visibility:hidden] [contain:layout_style] [[data-bottom-chrome-settling="true"]_&]:transition-transform [[data-bottom-chrome-settling="true"]_&]:duration-[220ms] [[data-bottom-chrome-settling="true"]_&]:ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none active:[--bottom-chrome-progress:var(--bottom-shell-pressed-progress)] data-[shell-pointer-pressed=true]:[--bottom-chrome-progress:var(--bottom-shell-pressed-progress)]`}
          style={{
            transform: model.navigationHidden
              ? undefined
              : BOTTOM_SCROLL_TRANSFORM,
          }}
        >
            {!suppressVoiceSlot ? (
            <div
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
            className='flex w-full justify-center transform-gpu will-change-[transform,opacity] [backface-visibility:hidden] [[data-bottom-chrome-hidden="true"]_&]:invisible [[data-bottom-chrome-hidden="true"]_&]:pointer-events-none [[data-bottom-chrome-settling="true"]_&]:transition-[transform,opacity] [[data-bottom-chrome-settling="true"]_&]:duration-[220ms] [[data-bottom-chrome-settling="true"]_&]:ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none'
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
