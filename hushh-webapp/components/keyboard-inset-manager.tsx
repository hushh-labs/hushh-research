"use client";

import { setNativePresentationKeyboardInset } from "@/lib/capacitor/native-presentation-regions";
import { useEffect } from "react";
import { Capacitor } from "@capacitor/core";

/**
 * KeyboardInsetManager — native/mobile-only runtime bridge for keyboard avoidance.
 *
 * Publishes the part of the on-screen keyboard that still covers the page as
 * `--kb-height` on <html> (the whole keyboard on iOS; on Android, whatever the
 * WebView's own resize has not already taken) and toggles
 * `html.kb-open`, so fixed / bottom-anchored surfaces (drawers, sheets, dialogs,
 * the chat composer) can lift their content above the keyboard with pure CSS.
 * It also scrolls a focused field into view for normal-flow forms (OTP, etc.).
 *
 * DESKTOP / LAPTOP IS 100% INERT. On a non-native, non-mobile-touch environment
 * this effect binds NOTHING: `--kb-height` stays `0px`, `.kb-open` never appears,
 * and no focusin handler runs. Every CSS consumer resolves to a no-op at
 * `--kb-height: 0px`, so the website / desktop layout is byte-for-byte unchanged.
 *
 * Strategy (see mobile-bug-log B21): keep Capacitor `Keyboard.resize:"none"` (the
 * native WKWebView frame never resizes → no per-frame `dvh` thrash / vault jank),
 * and do avoidance HERE, event-driven — once per keyboard transition, not per
 * animation frame. This breaks the historical `native`(jank) ↔ `none`(hidden) loop.
 */

// Real software keyboards are > ~250px tall. Ignore anything smaller so a mobile
// URL-bar collapse, soft focus, or a stray viewport resize never trips avoidance.
const KB_MIN_SHRINK_PX = 120;

function isMobileWebEnv(): boolean {
  if (typeof window === "undefined") return false;
  const coarsePointer =
    window.matchMedia?.("(pointer: coarse)").matches ?? false;
  const hasTouch =
    "ontouchstart" in window || (navigator.maxTouchPoints ?? 0) > 0;
  const narrow = window.matchMedia?.("(max-width: 820px)").matches ?? false;
  // All three required: a touchscreen laptop (fine pointer / wide) is treated as
  // desktop and stays fully inert.
  return coarsePointer && hasTouch && narrow;
}

/**
 * `px` is the inset (the part of the keyboard still covering the page);
 * `open` is whether a keyboard is up at all. They differ on Android, where
 * the viewport absorbs the keyboard: the inset is ~0 while the keyboard is
 * very much open, and everything keyed on `kb-open` (the fixed launcher
 * stepping aside, focused fields scrolling into view) still has to run.
 * `resizes` marks that platform (`html.kb-resizes`) for rules that differ.
 */
function setKeyboardHeight(px: number, open: boolean = px > 0, resizes = false): void {
  const root = document.documentElement;
  // Render-performance attribution only (the probe sets this for one launch
  // of a lane run; never in a normal session): leave the inset alone so the
  // keyboard's own presentation can be told apart from the page's response.
  if (root.dataset.perfExperiment?.split(",").includes("kb-inset-off")) return;
  const clamped = px > 0 ? Math.round(px) : 0;
  root.style.setProperty("--kb-height", `${clamped}px`);
  root.classList.toggle("kb-open", open);
  root.classList.toggle("kb-resizes", open && resizes);
  setNativePresentationKeyboardInset(clamped);
}

// A viewport that shrank by more than this for the keyboard absorbed it.
const KB_ABSORBED_MIN_PX = 120;

function isEditableElement(element: HTMLElement | null): element is HTMLElement {
  if (!element) return false;

  return (
    element.tagName === "INPUT" ||
    element.tagName === "TEXTAREA" ||
    element.isContentEditable
  );
}

export function KeyboardInsetManager() {
  useEffect(() => {
    if (typeof window === "undefined") return;

    const isNative = Capacitor.isNativePlatform();
    const mobileWeb = !isNative && isMobileWebEnv();

    // Firewall: desktop / laptop binds nothing and stays inert.
    if (!isNative && !mobileWeb) return;

    // Full-screen mobile-web surfaces already shrink with `dvh` when the
    // keyboard opens. Mark only Capacitor runtimes as needing a composer lift,
    // so those surfaces do not reserve the visual-viewport overlap twice.
    document.documentElement.classList.toggle("native-keyboard-inset", isNative);

    let disposed = false;
    let rafId = 0;
    let scrollGeneration = 0;
    const cleanups: Array<() => void> = [];

    const cancelScroll = () => {
      scrollGeneration++;
      cancelAnimationFrame(rafId);
      rafId = 0;
    };
    const scrollEditableIntoView = (element: HTMLElement | null) => {
      cancelScroll();
      if (!isEditableElement(element)) return;
      // Fixed keyboard-anchored layers already track visualViewport through
      // --kb-height. Scrolling their autofocus target feeds viewport movement
      // back into that same measurement and makes the command palette jump.
      if (element.closest('[data-keyboard-anchor="bottom"]')) return;

      const generation = scrollGeneration;
      // A native keyboard event lands after focus. Wait for the inset style and
      // the form's keyboard-reduced scroll area to commit, then reveal only the
      // focused control. `nearest` preserves the Figma composition instead of
      // re-centering the whole screen while someone types a phone number.
      rafId = requestAnimationFrame(() => {
        if (disposed || generation !== scrollGeneration) return;
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          if (disposed || generation !== scrollGeneration ||
              !document.documentElement.classList.contains("kb-open") ||
              document.activeElement !== element || !element.isConnected ||
              element.closest('[inert], [aria-hidden="true"]')) return;
          element.scrollIntoView({ block: "nearest" });
        });
      });
    };

    const scrollFocusedEditableIntoView = () => {
      scrollEditableIntoView(document.activeElement as HTMLElement | null);
    };

    // Focusin net — once the keyboard is up, center the focused field in its
    // nearest scroll container. Covers normal-flow forms (OTP, onboarding,
    // profile) with no per-screen code.
    const onFocusIn = (event: FocusEvent) => {
      cancelScroll();
      if (!document.documentElement.classList.contains("kb-open")) return;
      scrollEditableIntoView(event.target as HTMLElement | null);
    };
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("focusout", cancelScroll, true);
    cleanups.push(() =>
      document.removeEventListener("focusin", onFocusIn, true),
    );
    cleanups.push(() => document.removeEventListener("focusout", cancelScroll, true));
    cleanups.push(cancelScroll);

    if (isNative) {
      // Native: authoritative keyboard height from @capacitor/keyboard, less
      // whatever the web view has already given up for it. iOS keeps its
      // frame (resize "none"), so nothing is absorbed and the full height is
      // published. Android shrinks the WebView for the keyboard even with
      // adjustNothing (measured on a Galaxy S24 Ultra: 3120 -> 1775 px with
      // the keyboard up), so publishing the full height there subtracted the
      // keyboard twice: the vault gate's box collapsed to 44 dp and clipped
      // the field, the Unlock button and every link (mobile bug log B54).
      // Only the part of the keyboard still covering the viewport is an inset.
      const absorbsKeyboard = Capacitor.getPlatform() === "android";
      let keyboardPx = 0;
      let baselineInnerHeight = window.innerHeight;
      const publishInset = () => {
        if (keyboardPx <= 0) {
          setKeyboardHeight(0);
          return;
        }
        // iOS keeps the WKWebView frame for the keyboard (resize:"none").
        // Rotation or scene resizing may shorten that frame independently;
        // subtracting that change hides a real keyboard. The iPad plugin
        // supplies a window-adjusted height; preserve its reported value.
        const absorbed = absorbsKeyboard
          ? Math.max(0, baselineInnerHeight - window.innerHeight)
          : 0;
        setKeyboardHeight(Math.max(0, keyboardPx - absorbed), true, absorbed >= KB_ABSORBED_MIN_PX);
      };
      // Android can report willShow before the WebView shrinks, and grow
      // the WebView before willHide. Sample provisional geometry once just
      // before paint so an already absorbed keyboard never lifts the tree
      // and drops it again within the same frame.
      let insetFrame = 0;
      const cancelInset = () => {
        if (insetFrame) cancelAnimationFrame(insetFrame);
        insetFrame = 0;
      };
      cleanups.push(cancelInset);
      const scheduleInset = () => {
        if (insetFrame) return;
        insetFrame = requestAnimationFrame(() => {
          insetFrame = 0;
          publishInset();
        });
      };
      const onWindowResize = () => {
        // With no keyboard up, a taller viewport is the new baseline (an
        // orientation change, the system bars settling). A shorter one is
        // left alone: on Android the resize can land before the keyboard
        // event, and adopting it would hide the shrink this corrects for.
        if (keyboardPx <= 0) {
          if (window.innerHeight > baselineInnerHeight) baselineInnerHeight = window.innerHeight;
          return;
        }
        if (absorbsKeyboard) scheduleInset();
        else publishInset();
      };
      const onOrientationChange = () => {
        if (keyboardPx <= 0) baselineInnerHeight = window.innerHeight;
      };
      window.addEventListener("resize", onWindowResize);
      window.addEventListener("orientationchange", onOrientationChange);
      cleanups.push(() => {
        window.removeEventListener("resize", onWindowResize);
        window.removeEventListener("orientationchange", onOrientationChange);
      });
      // Dynamic import keeps SSR / static export safe.
      const listenerHandles: Array<{ remove: () => void }> = [];
      void import("@capacitor/keyboard")
        .then(({ Keyboard }) => {
          if (disposed) return;
          const register = (promise: Promise<{ remove: () => void }>) => {
            void promise.then((handle) => {
              if (disposed) handle.remove();
              else listenerHandles.push(handle);
            });
          };
          // iOS normally emits `will*`, but an interrupted animation/reopened
          // command palette can arrive only as `did*`. Subscribe to both so the
          // CSS inset always converges on the keyboard's final geometry.
          const handleKeyboardShow = (height: number, provisional = false) => {
            keyboardPx = height > 0 ? height : 0;
            if (absorbsKeyboard && provisional) scheduleInset();
            else {
              cancelInset();
              publishInset();
            }
            // `focusin` fires before iOS publishes keyboard visibility, so it
            // intentionally does nothing on a first focus. The native event is
            // the authoritative second chance that keeps the active phone/OTP
            // field above the keyboard without moving the whole viewport.
            scrollFocusedEditableIntoView();
          };
          register(
            Keyboard.addListener("keyboardWillShow", (info) =>
              handleKeyboardShow(info.keyboardHeight ?? 0, true),
            ),
          );
          register(
            Keyboard.addListener("keyboardDidShow", (info) =>
              handleKeyboardShow(info.keyboardHeight ?? 0),
            ),
          );
          const handleKeyboardHide = () => {
            cancelScroll();
            cancelInset();
            keyboardPx = 0;
            setKeyboardHeight(0);
          };
          register(Keyboard.addListener("keyboardWillHide", handleKeyboardHide));
          register(Keyboard.addListener("keyboardDidHide", handleKeyboardHide));
        })
        .catch(() => {
          /* plugin unavailable → stay inert */
        });
      cleanups.push(() => listenerHandles.forEach((handle) => handle.remove()));
    } else {
      // Mobile web: detect both visual-viewport keyboards (iOS Safari, Chrome
      // resizes-visual) and layout-resizing keyboards (Android Chrome with
      // bottom toolbar, Samsung Internet, Firefox Mobile). Computing keyboard
      // openness from total viewport shrink (rather than bottom overlap after
      // subtracting vv.offsetTop) ensures browser panning never drops kb-open
      // or leaves the bottom tab bar stranded mid-screen with a dead gap.
      const vv = window.visualViewport;
      let baselineInnerHeight = Math.max(
        window.innerHeight,
        vv ? vv.height : window.innerHeight,
      );
      let baselineInnerWidth = window.innerWidth;
      let keyboardWasOpen = false;
      let blurSettleTimer: number | null = null;
      let focusSyncRaf = 0;

      const clearBlurSettle = () => {
        if (blurSettleTimer !== null) {
          window.clearTimeout(blurSettleTimer);
          blurSettleTimer = null;
        }
      };

      const onViewport = () => {
        const innerHeight = window.innerHeight;
        const innerWidth = window.innerWidth;
        const visibleHeight = vv ? vv.height : innerHeight;
        const visibleTop = vv ? vv.offsetTop : 0;

        // Orientation or split-screen width change establishes a new baseline.
        if (Math.abs(innerWidth - baselineInnerWidth) > 40) {
          baselineInnerWidth = innerWidth;
          baselineInnerHeight = Math.max(innerHeight, visibleHeight);
        }

        // Adopt taller viewports (browser URL bar collapsing, keyboard closing).
        const maxObservedHeight = Math.max(innerHeight, visibleHeight);
        if (maxObservedHeight > baselineInnerHeight) {
          baselineInnerHeight = maxObservedHeight;
        }

        const editableFocused = isEditableElement(
          document.activeElement as HTMLElement | null,
        );
        if (editableFocused) clearBlurSettle();

        const visualShrink = Math.max(0, innerHeight - visibleHeight);
        const layoutShrink = Math.max(0, baselineInnerHeight - innerHeight);
        const bottomOverlap = Math.max(
          0,
          innerHeight - (visibleHeight + visibleTop),
        );

        const visualKeyboardOpen = visualShrink > KB_MIN_SHRINK_PX;
        const resizedKeyboardOpen =
          layoutShrink >= KB_ABSORBED_MIN_PX &&
          (editableFocused || keyboardWasOpen);
        const keyboardOpen = visualKeyboardOpen || resizedKeyboardOpen;
        const resizesLayout =
          keyboardOpen &&
          layoutShrink >= KB_ABSORBED_MIN_PX &&
          visualShrink <= KB_MIN_SHRINK_PX;

        const justOpened = keyboardOpen && !keyboardWasOpen;
        keyboardWasOpen = keyboardOpen;

        if (!keyboardOpen) cancelScroll();
        setKeyboardHeight(
          keyboardOpen ? bottomOverlap : 0,
          keyboardOpen,
          resizesLayout,
        );

        // Publish exact visual viewport metrics so fixed surfaces and docked
        // message/chat layers align 1:1 with the visible band across panning
        // and layout-resizing mobile browsers.
        if (keyboardOpen) {
          document.documentElement.style.setProperty(
            "--kb-visible-height",
            `${Math.round(visibleHeight)}px`,
          );
          document.documentElement.style.setProperty(
            "--kb-visible-top",
            `${Math.round(visibleTop)}px`,
          );
          if (justOpened) scrollFocusedEditableIntoView();
        } else {
          document.documentElement.style.removeProperty("--kb-visible-height");
          document.documentElement.style.removeProperty("--kb-visible-top");
        }
      };

      const onMobileWebFocusIn = () => {
        clearBlurSettle();
        onViewport();
        cancelAnimationFrame(focusSyncRaf);
        focusSyncRaf = requestAnimationFrame(() => {
          focusSyncRaf = 0;
          if (!disposed) onViewport();
        });
      };

      const onMobileWebFocusOut = () => {
        clearBlurSettle();
        // If the browser shrank the layout viewport for a split-screen resize
        // rather than a keyboard and the field just blurred, reconcile the
        // baseline once the keyboard dismiss window has passed.
        blurSettleTimer = window.setTimeout(() => {
          blurSettleTimer = null;
          if (disposed) return;
          if (isEditableElement(document.activeElement as HTMLElement | null)) {
            return;
          }
          const currentVisible = vv ? vv.height : window.innerHeight;
          const currentVisualShrink = Math.max(
            0,
            window.innerHeight - currentVisible,
          );
          if (
            currentVisualShrink <= KB_MIN_SHRINK_PX &&
            baselineInnerHeight - window.innerHeight >= KB_ABSORBED_MIN_PX
          ) {
            baselineInnerHeight = Math.max(window.innerHeight, currentVisible);
            onViewport();
          }
        }, 350);
      };

      const onOrientationChange = () => {
        baselineInnerWidth = window.innerWidth;
        baselineInnerHeight = Math.max(
          window.innerHeight,
          vv ? vv.height : window.innerHeight,
        );
        onViewport();
      };

      vv?.addEventListener("resize", onViewport);
      vv?.addEventListener("scroll", onViewport);
      window.addEventListener("resize", onViewport);
      window.addEventListener("orientationchange", onOrientationChange);
      document.addEventListener("focusin", onMobileWebFocusIn, true);
      document.addEventListener("focusout", onMobileWebFocusOut, true);
      onViewport();
      cleanups.push(() => {
        clearBlurSettle();
        cancelAnimationFrame(focusSyncRaf);
        vv?.removeEventListener("resize", onViewport);
        vv?.removeEventListener("scroll", onViewport);
        window.removeEventListener("resize", onViewport);
        window.removeEventListener("orientationchange", onOrientationChange);
        document.removeEventListener("focusin", onMobileWebFocusIn, true);
        document.removeEventListener("focusout", onMobileWebFocusOut, true);
        document.documentElement.style.removeProperty("--kb-visible-height");
        document.documentElement.style.removeProperty("--kb-visible-top");
      });
    }

    // Always reset the inset on unmount.
    cleanups.push(() => {
      setKeyboardHeight(0);
      document.documentElement.classList.remove("native-keyboard-inset");
    });

    return () => {
      disposed = true;
      cleanups.forEach((fn) => fn());
    };
  }, []);

  return null;
}
