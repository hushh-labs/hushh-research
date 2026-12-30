"use client";

import { setNativePresentationKeyboardInset } from "@/lib/capacitor/native-presentation-regions";
import { useEffect } from "react";
import { isMotionActive } from "@hushh/morphy/physics/motion-activity";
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

const NATIVE_KEYBOARD_EVENT = "hushh-native-keyboard";

type NativeKeyboardDetail = {
  phase: "start" | "progress" | "end";
  heightDp: number;
  targetDp: number;
  open: boolean;
  animated: boolean;
  at?: number;
};

declare global {
  interface Window {
    __HUSHH_NATIVE_KEYBOARD_FORWARDER__?: boolean;
    __HUSHH_NATIVE_KEYBOARD_ANIMATING__?: boolean;
    __HUSHH_NATIVE_KEYBOARD_STATE__?: NativeKeyboardDetail;
    __HUSHH_KB_OPEN__?: boolean;
    __HUSHH_KB_HEIGHT_PX__?: number;
  }
}

type LiveTypingBar = {
  kind: "one-chat" | "messages";
  shell: HTMLElement | null;
  barTargets: HTMLElement[];
  anchorBar: HTMLElement | null;
  docked: boolean;
  listScroll: HTMLElement | null;
  listTarget: HTMLElement | null;
  clipListTop: boolean;
};

type ActiveListMotion = {
  scroll: HTMLElement;
  target: HTMLElement;
  clipTop: boolean;
  baseline: "closed" | "open";
  reservationPx: number;
  extraOffsetPx: number;
  startBarLift: number;
  targetBarLift: number;
  maxTravelPx: number;
};

const NON_BAR_FOCUS =
  '[data-slot="dialog-content"],[data-slot="sheet-content"],[data-vaul-drawer],[data-agent-history-drawer],[data-circle-chat-composer],[data-voice-mode="typing"]';
const BAR_FOCUS =
  '[data-agent-chat-composer-form="root"],[data-agent-dock-composer],[data-direct-message-composer-input]';

const KB_SURFACE =
  '[data-slot="dialog-content"],[data-slot="sheet-content"],[data-vaul-drawer],[data-agent-history-drawer]';
const kbHosts = new Set<HTMLElement>();

/**
 * Where the keyboard height is published. Every element inherits a custom
 * property from <html>, so writing it there restyles the whole app, hidden
 * tabs and closed panes included. A sheet, dialog or drawer sits directly
 * under <body>, apart from the app, so while its own field is focused it
 * alone gets the height and the page behind it is left alone. The native
 * overlay geometry is computed on <html>, so that mode keeps the root write.
 */
function keyboardHost(): HTMLElement {
  const root = document.documentElement;
  const surface = document.activeElement?.closest<HTMLElement>(KB_SURFACE);
  if (!surface || root.hasAttribute("data-mark-native-seat")) return root;
  let host = surface;
  while (host.parentElement && host.parentElement !== document.body) host = host.parentElement;
  return host.parentElement && !host.matches("[data-app-shell-root], :has([data-app-shell-root])") ? host : root;
}

const isVisible = (el: HTMLElement | null): el is HTMLElement =>
  Boolean(el?.isConnected && !el.closest("[hidden],[inert],.hidden"));

function activeEditableKind(): "none" | "typing-bar" | "other" {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !isEditableElement(active)) return "none";
  if (active.closest(NON_BAR_FOCUS)) return "other";
  return active.closest(BAR_FOCUS) ? "typing-bar" : "other";
}

function findVisible(selector: string): HTMLElement | null {
  const nodes = document.querySelectorAll<HTMLElement>(selector);
  for (let i = 0; i < nodes.length; i++) if (isVisible(nodes[i]!)) return nodes[i]!;
  return null;
}

function dockedBarTargets(shell: HTMLElement): { barTargets: HTMLElement[]; anchorBar: HTMLElement | null } {
  const slot = shell.querySelector<HTMLElement>("[data-bottom-shell-agent-slot]");
  const mask = shell.querySelector<HTMLElement>('[data-testid="bottom-app-shell-mask-frame"]');
  const anchorBar = isVisible(slot) ? slot : null;
  const barTargets: HTMLElement[] = [];
  if (anchorBar) barTargets.push(anchorBar);
  if (isVisible(mask)) barTargets.push(mask);
  return { barTargets, anchorBar };
}

/**
 * Selects ONLY the One chat or open Messages thread typing bar (plus active
 * list behind it) for Android per-frame GPU lift. Dialogs, sheets, forms,
 * search fields, Location, circle chat, voice typing, and bottom nav are excluded.
 */
function selectLiveTypingBar(): LiveTypingBar | null {
  if (activeEditableKind() === "other") return null;

  const chatShell = findVisible("[data-app-bottom-shell][data-agent-dock-chat]:not([data-native-agent-dock])");
  if (
    chatShell &&
    !chatShell.querySelector('[data-voice-mode="typing"]') &&
    !chatShell.querySelector("[data-agent-dock-composer][hidden]")
  ) {
    const { barTargets, anchorBar } = dockedBarTargets(chatShell);
    if (barTargets.length > 0) {
      const listScroll = findVisible('.agent-chat-workspace[data-agent-chat-route="root"] [role="region"][aria-label="Agent conversation history"]');
      const firstChild = listScroll?.firstElementChild;
      return {
        kind: "one-chat", shell: chatShell, barTargets, anchorBar, docked: true,
        listScroll, listTarget: firstChild instanceof HTMLElement ? firstChild : null, clipListTop: false,
      };
    }
  }

  const msgShell = findVisible("[data-app-bottom-shell][data-messages-dock]:not([data-native-agent-dock])");
  const dmPage = findVisible('[data-direct-message-page="true"][data-chat-lane="people"][data-chat-open="true"]');
  if (
    msgShell && dmPage &&
    !msgShell.querySelector('[data-voice-mode="typing"],[data-circle-chat-composer],[data-direct-message-inbox-composer="true"],[data-agent-dock-composer][hidden]')
  ) {
    const { barTargets, anchorBar } = dockedBarTargets(msgShell);
    if (barTargets.length > 0) {
      const listScroll = dmPage.querySelector<HTMLElement>('[data-testid="direct-message-list"]');
      return {
        kind: "messages", shell: msgShell, barTargets, anchorBar, docked: true,
        listScroll, listTarget: listScroll, clipListTop: true,
      };
    }
  }

  const composer = findVisible('.agent-chat-workspace[data-agent-chat-route="root"] [data-agent-chat-composer-form="root"]');
  if (composer) {
    const listScroll = composer.closest('.agent-chat-workspace[data-agent-chat-route="root"]')
      ?.querySelector<HTMLElement>('[role="region"][aria-label="Agent conversation history"]') ?? null;
    const firstChild = listScroll?.firstElementChild;
    return {
      kind: "one-chat", shell: null, barTargets: [composer], anchorBar: composer, docked: false,
      listScroll, listTarget: firstChild instanceof HTMLElement ? firstChild : null, clipListTop: false,
    };
  }
  return null;
}

function readPxVar(el: HTMLElement | null, prop: string): number | null {
  if (!el) return null;
  const raw = el.style.getPropertyValue(prop).trim() || getComputedStyle(el).getPropertyValue(prop).trim();
  if (!raw) return null;
  const n = parseFloat(raw);
  return Number.isFinite(n) ? (raw.endsWith("rem") ? n * 16 : n) : null;
}

const barLiftAt = (h: number, res: number, extra: number) => Math.max(0, h - res + extra);

function clearLiveOnElement(el: HTMLElement): void {
  el.removeAttribute("data-kb-live");
  el.style.removeProperty("transition");
  el.style.removeProperty("--kb-live-height");
  el.style.removeProperty("--kb-live-list-offset");
  el.style.removeProperty("--kb-live-list-clip-top");
}

function writeLiveBar(px: number, targets: HTMLElement[], initAnimated?: boolean): void {
  const value = `${px > 0 ? Math.round(px * 100) / 100 : 0}px`;
  for (let i = 0; i < targets.length; i++) {
    const el = targets[i]!;
    if (initAnimated !== undefined) {
      if (el.getAttribute("data-kb-live") !== "open") el.setAttribute("data-kb-live", "open");
      if (initAnimated && el.style.transition !== "none") el.style.transition = "none";
    }
    if (el.style.getPropertyValue("--kb-live-height") !== value) {
      el.style.setProperty("--kb-live-height", value);
    }
  }
}

function initListMotion(
  sel: LiveTypingBar,
  open: boolean,
  liveDp: number,
  targetDp: number,
): ActiveListMotion | null {
  const { listScroll: scroll, listTarget: target, clipListTop: clipTop, anchorBar, kind, docked, shell } = sel;
  if (!scroll || !target || !scroll.isConnected || isMotionActive()) return null;
  const reservationPx = Math.max(
    0,
    docked
      ? (readPxVar(shell, "--app-bottom-shell-keyboard-reservation") ?? readPxVar(document.documentElement, "--app-bottom-shell-height") ?? 0)
      : (readPxVar(document.documentElement, "--app-bottom-shell-height") ?? 72),
  );
  const extraOffsetPx = docked ? 8 : 0;
  const distBottom = Math.max(0, scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop);

  if (open) {
    const targetBarLift = barLiftAt(targetDp || liveDp, reservationPx, extraOffsetPx);
    const anchorRect = anchorBar?.getBoundingClientRect();
    if (targetBarLift <= 0 || distBottom > 24 || !anchorRect || anchorRect.height <= 0) return null;
    const contentBottom = target !== scroll
      ? target.getBoundingClientRect().bottom
      : scroll.lastElementChild?.getBoundingClientRect().bottom ?? 0;
    const maxTravelPx = contentBottom > 0
      ? Math.max(0, Math.min(targetBarLift, Math.round((contentBottom - (anchorRect.top - targetBarLift)) * 100) / 100))
      : 0;
    if (maxTravelPx <= 0) return null;
    return {
      scroll, target, clipTop, baseline: "closed", reservationPx, extraOffsetPx,
      startBarLift: barLiftAt(liveDp, reservationPx, extraOffsetPx), targetBarLift, maxTravelPx,
    };
  }

  // Closing: One chat keeps full-height scroll container with padding-bottom;
  // Messages shrinks `.page` under `overflow: hidden` until END.
  if (kind !== "one-chat") return null;
  const startBarLift = barLiftAt(liveDp, reservationPx, extraOffsetPx);
  const maxTravelPx = startBarLift > 0 && scroll.scrollTop > 0
    ? Math.max(0, Math.min(scroll.scrollTop, startBarLift, Math.max(0, liveDp - reservationPx) - distBottom))
    : 0;
  if (maxTravelPx <= 0) return null;
  return {
    scroll, target, clipTop: false, baseline: "open", reservationPx, extraOffsetPx,
    startBarLift, targetBarLift: 0, maxTravelPx,
  };
}

// The list stays in its last settled layout through any number of reversals.
// Each live height maps to the same offset in either direction.
function listOffsetAt(motion: ActiveListMotion, height: number): number {
  const lift = barLiftAt(height, motion.reservationPx, motion.extraOffsetPx);
  if (motion.baseline === "closed") {
    const clearance = motion.targetBarLift - motion.maxTravelPx;
    return -Math.min(motion.maxTravelPx, Math.max(0, lift - clearance));
  }
  const progress = Math.max(0, Math.min(1, 1 - lift / motion.startBarLift));
  return progress * motion.maxTravelPx;
}

function applyListFrame(motion: ActiveListMotion, liveDp: number): void {
  const { target } = motion;
  if (target.dataset.kbLive !== "open") target.dataset.kbLive = "open";
  const offset = Math.round(listOffsetAt(motion, liveDp) * 100) / 100;
  const value = `${offset}px`;
  if (target.style.getPropertyValue("--kb-live-list-offset") === value) return;
  target.style.setProperty("--kb-live-list-offset", value);
  if (motion.clipTop) target.style.setProperty("--kb-live-list-clip-top", `${-offset}px`);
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
  const nextHeight = `${clamped}px`;
  const nextResizes = open && resizes;
  window.__HUSHH_KB_OPEN__ = open;
  window.__HUSHH_KB_HEIGHT_PX__ = clamped;
  // A surface keeps its height until the keyboard closes, so moving to a field
  // in another surface never drops the first one behind the keyboard.
  for (const host of kbHosts) {
    if (clamped > 0 && host.isConnected) continue;
    if (host !== root) host.style.removeProperty("--kb-height");
    kbHosts.delete(host);
  }
  if (clamped > 0) kbHosts.add(keyboardHost());
  for (const host of clamped > 0 ? kbHosts : [root]) {
    if (host.style.getPropertyValue("--kb-height") !== nextHeight) {
      host.style.setProperty("--kb-height", nextHeight);
    }
  }
  if (root.style.getPropertyValue("--kb-live-height")) {
    root.style.removeProperty("--kb-live-height");
  }
  if (root.classList.contains("kb-open") !== open) {
    root.classList.toggle("kb-open", open);
  }
  if (root.classList.contains("kb-resizes") !== nextResizes) {
    root.classList.toggle("kb-resizes", nextResizes);
  }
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
    const isKeyboardOpenNow = () =>
      Boolean(window.__HUSHH_KB_OPEN__) || document.documentElement.classList.contains("kb-open");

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
              !isKeyboardOpenNow() ||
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
      if (!isKeyboardOpenNow()) return;
      const height = window.__HUSHH_KB_HEIGHT_PX__ ?? 0;
      const target = event.target as HTMLElement | null;
      // A sheet that opens over the keyboard may focus its own frame first.
      const needsHeight = Boolean(target?.closest(KB_SURFACE)) || isEditableElement(target);
      if (height > 0 && needsHeight && !kbHosts.has(keyboardHost())) {
        setKeyboardHeight(height, true, document.documentElement.classList.contains("kb-resizes"));
      }
      scrollEditableIntoView(target);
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
      // published. On Android API 30+, native KeyboardInsetForwarder keeps
      // container paddingBottom = 0 (absorbed = 0) and streams VSync frames;
      // legacy Android < 30 shrinks the WebView and uses the B54 fallback.
      const absorbsKeyboard = Capacitor.getPlatform() === "android";
      let keyboardPx = 0;
      let baselineInnerHeight = window.innerHeight;
      let lastAbsorbed = 0;
      let nativeForwarderActive =
        absorbsKeyboard && Boolean(window.__HUSHH_NATIVE_KEYBOARD_FORWARDER__);
      const publishInset = () => {
        if (keyboardPx <= 0) {
          lastAbsorbed = 0;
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
        lastAbsorbed = absorbed;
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

      let activeBarTargets: HTMLElement[] = [];
      let activeListMotion: ActiveListMotion | null = null;
      let openedForTypingBar = false;
      let liveInput: Element | null = null;
      let awaitingStart = true;
      const settledTargets = new Set<HTMLElement>();
      let targetObserver: MutationObserver | null = null;

      const disconnectObserver = () => {
        targetObserver?.disconnect();
        targetObserver = null;
      };

      const clearAllLive = () => {
        for (const el of settledTargets) clearLiveOnElement(el);
        liveInput = null;
        settledTargets.clear();
        activeBarTargets = [];
        activeListMotion = null;
        disconnectObserver();
      };

      // The bar went away mid-move: whatever comes next follows the settled inset.
      const releaseLive = () => {
        const wasLive = activeBarTargets.length > 0;
        openedForTypingBar = false;
        clearAllLive();
        if (wasLive) setKeyboardHeight(keyboardPx, keyboardPx > 0);
      };

      const onNativeFocus = (event: FocusEvent) => {
        if (!(event.target instanceof HTMLElement) || !isEditableElement(event.target)) return;
        if (event.target === liveInput) return;
        const typing = activeEditableKind() === "typing-bar";
        if (typing && !liveInput && activeBarTargets.length) {
          liveInput = event.target;
          return;
        }
        if (activeBarTargets.length || !typing) releaseLive();
      };

      const syncObserver = () => {
        disconnectObserver();
        if (disposed || typeof MutationObserver === "undefined" || settledTargets.size === 0) return;
        const observer = new MutationObserver(() => reconcileStale());
        const observed = new Set<Element>();
        document.querySelectorAll("[data-app-bottom-shell]").forEach((host) => {
          observed.add(host);
          observer.observe(host, {
            attributes: true, subtree: true, childList: true,
            attributeFilter: ["data-agent-dock-chat", "data-messages-dock", "data-voice-mode", "data-direct-message-inbox-composer", "hidden"],
          });
        });
        document.querySelectorAll("[data-direct-message-page]").forEach((page) => {
          observer.observe(page, { attributes: true, attributeFilter: ["data-chat-open", "data-chat-lane", "hidden", "inert"] });
          observed.add(page);
        });
        for (const el of settledTargets) {
          for (let cur: Node | null = el.parentNode; cur instanceof Element; cur = cur.parentNode) {
            if (!observed.has(cur)) {
              observed.add(cur);
              observer.observe(cur, { childList: true, attributes: true, attributeFilter: ["hidden", "inert", "data-chat-open"] });
            }
            if (cur === document.body) break;
          }
        }
        targetObserver = observer;
      };

      const reconcileStale = () => {
        if (settledTargets.size === 0) { disconnectObserver(); return; }
        const sel = selectLiveTypingBar();
        if (!sel || !activeBarTargets.some((el) => el.isConnected && sel.barTargets.includes(el))) {
          releaseLive();
          return;
        }
        const valid = new Set(sel.barTargets);
        if (sel.listTarget) valid.add(sel.listTarget);
        activeBarTargets = activeBarTargets.filter((el) => el.isConnected && valid.has(el));
        if (activeListMotion && (!activeListMotion.target.isConnected || activeListMotion.target !== sel.listTarget)) {
          activeListMotion = null;
        }
        for (const el of Array.from(settledTargets)) {
          if (!el.isConnected || !valid.has(el)) {
            clearLiveOnElement(el);
            settledTargets.delete(el);
          }
        }
        syncObserver();
      };

      const beginLive = (sel: LiveTypingBar | null, open: boolean, liveDp: number, targetDp: number, animated: boolean) => {
        if (sel && activeBarTargets.length === sel.barTargets.length &&
            activeBarTargets.every((el, i) => el === sel.barTargets[i]) &&
            (!activeListMotion || activeListMotion.target === sel.listTarget)) {
          writeLiveBar(liveDp, activeBarTargets);
          if (activeListMotion) applyListFrame(activeListMotion, liveDp);
          return;
        }
        clearAllLive();
        if (!sel) return;
        liveInput = activeEditableKind() === "typing-bar" ? document.activeElement : null;
        activeBarTargets = sel.barTargets;
        activeListMotion = initListMotion(sel, open, liveDp, targetDp);
        writeLiveBar(liveDp, activeBarTargets, animated);
        activeBarTargets.forEach((el) => settledTargets.add(el));
        if (activeListMotion) {
          settledTargets.add(activeListMotion.target);
          applyListFrame(activeListMotion, liveDp);
        }
        syncObserver();
      };

      const onNativeKeyboard = (event: Event) => {
        const detail = (event as CustomEvent<NativeKeyboardDetail>).detail;
        if (!detail || !absorbsKeyboard) return;
        nativeForwarderActive = true;
        cancelInset();

        // With KeyboardInsetForwarder active (API 30+), container paddingBottom
        // is 0 so viewport deltas are rotation/split-screen, never absorption.
        const liveEffective = Math.max(0, detail.heightDp || 0);
        const targetEffective = Math.max(0, detail.targetDp || 0);
        const perfDisabled = Boolean(document.documentElement.dataset.perfExperiment?.split(",").includes("kb-inset-off"));

        if (detail.phase === "start" || (detail.phase === "progress" && awaitingStart)) {
          // Mounting mid-animation may miss START. A focus transfer, however,
          // must not let the next progress frame reclaim the previous list.
          awaitingStart = false;
          keyboardPx = detail.open ? targetEffective || liveEffective : 0;
          if (!detail.open) cancelScroll();
          if (perfDisabled) { clearAllLive(); return; }
          window.__HUSHH_KB_OPEN__ = Boolean(detail.open);
          const sel = detail.open || openedForTypingBar || activeEditableKind() === "typing-bar"
            ? selectLiveTypingBar() : null;
          if (detail.open) openedForTypingBar = sel !== null;
          beginLive(sel, Boolean(detail.open), liveEffective, targetEffective, Boolean(detail.animated));
          // Forms, sheets and dialogs have no live bar: they move with the keyboard
          // on the shared CSS transition, as on iOS, not after it has settled.
          if (!sel) {
            setKeyboardHeight(keyboardPx, keyboardPx > 0);
            if (detail.open) scrollFocusedEditableIntoView();
          }
          return;
        }

        if (detail.phase === "progress") {
          if (perfDisabled) return;
          writeLiveBar(liveEffective, activeBarTargets);
          if (activeListMotion) applyListFrame(activeListMotion, liveEffective);
          return;
        }

        awaitingStart = true;
        // phase === "end": ONE <html> write + synchronous live cleanup & list scroll sync.
        const rawSettledPx = detail.open ? targetEffective || liveEffective : 0;
        const clamped = rawSettledPx > 0 ? Math.round(rawSettledPx) : 0;
        const settledOpen = Boolean(detail.open) && clamped > 0;
        keyboardPx = settledOpen ? rawSettledPx : 0;
        lastAbsorbed = 0;
        if (!settledOpen) cancelScroll();
        if (perfDisabled) { clearAllLive(); return; }

        if (settledOpen) {
          const sel = selectLiveTypingBar();
          openedForTypingBar = sel !== null;
          const motion = activeListMotion;
          const reveal = motion?.baseline === "closed" && motion.target === sel?.listTarget &&
            motion.scroll.isConnected && !isMotionActive()
            ? { scroll: motion.scroll, top: motion.scroll.scrollTop - Math.round(listOffsetAt(motion, rawSettledPx)) }
            : null;
          setKeyboardHeight(clamped, true, false);
          clearAllLive();
          if (reveal) reveal.scroll.scrollTop = reveal.top;
          scrollFocusedEditableIntoView();
        } else {
          openedForTypingBar = false;
          clearAllLive();
          setKeyboardHeight(0, false, false);
        }
      };

      if (absorbsKeyboard) {
        document.addEventListener("focusin", onNativeFocus, true);
        window.addEventListener(NATIVE_KEYBOARD_EVENT, onNativeKeyboard);
        window.addEventListener("popstate", reconcileStale);
        if (
          window.__HUSHH_NATIVE_KEYBOARD_FORWARDER__ &&
          !window.__HUSHH_NATIVE_KEYBOARD_ANIMATING__ &&
          window.__HUSHH_NATIVE_KEYBOARD_STATE__?.phase === "end"
        ) {
          onNativeKeyboard(new CustomEvent(NATIVE_KEYBOARD_EVENT, { detail: window.__HUSHH_NATIVE_KEYBOARD_STATE__ }));
        }
        cleanups.push(() => {
          document.removeEventListener("focusin", onNativeFocus, true);
          window.removeEventListener(NATIVE_KEYBOARD_EVENT, onNativeKeyboard);
          window.removeEventListener("popstate", reconcileStale);
          clearAllLive();
        });
      }

      const onWindowResize = () => {
        // With no keyboard up, a taller viewport is the new baseline (an
        // orientation change, the system bars settling). A shorter one is
        // left alone: on Android the resize can land before the keyboard
        // event, and adopting it would hide the shrink this corrects for.
        if (keyboardPx <= 0) {
          if (window.innerHeight > baselineInnerHeight) baselineInnerHeight = window.innerHeight;
          return;
        }
        if (nativeForwarderActive) return;
        if (absorbsKeyboard) {
          const currentAbsorbed = Math.max(0, baselineInnerHeight - window.innerHeight);
          // Fallback close guard (legacy Android < 30): when a resizing WebView
          // expands before delayed `keyboardWillHide`, do not bounce `--kb-height`.
          if (lastAbsorbed >= KB_ABSORBED_MIN_PX && currentAbsorbed < 8) {
            cancelScroll(); cancelInset(); keyboardPx = 0; lastAbsorbed = 0;
            setKeyboardHeight(0);
            return;
          }
          scheduleInset();
        } else {
          publishInset();
        }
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
            if (nativeForwarderActive || (absorbsKeyboard && window.__HUSHH_NATIVE_KEYBOARD_FORWARDER__)) {
              nativeForwarderActive = true;
              return;
            }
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
            if (nativeForwarderActive || (absorbsKeyboard && window.__HUSHH_NATIVE_KEYBOARD_FORWARDER__)) {
              nativeForwarderActive = true;
              return;
            }
            cancelScroll();
            cancelInset();
            keyboardPx = 0;
            lastAbsorbed = 0;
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
