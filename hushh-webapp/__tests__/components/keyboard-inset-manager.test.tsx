import { readFileSync } from "node:fs";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type KeyboardHandler = (info: { keyboardHeight?: number }) => void;
const handlers = new Map<string, KeyboardHandler>();
const native = vi.hoisted(() => ({ platform: "android" }));

vi.mock("@capacitor/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@capacitor/core")>();
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      isNativePlatform: () => true,
      getPlatform: () => native.platform,
    },
  };
});

vi.mock("@capacitor/keyboard", () => ({
  Keyboard: {
    addListener: (event: string, handler: KeyboardHandler) => {
      handlers.set(event, handler);
      return Promise.resolve({ remove: () => handlers.delete(event) });
    },
  },
}));

import { KeyboardInsetManager } from "@/components/keyboard-inset-manager";

function setInnerHeight(px: number) {
  Object.defineProperty(window, "innerHeight", { configurable: true, value: px });
}

async function mount() {
  render(<KeyboardInsetManager />);
  // The plugin is imported lazily; let its listeners register.
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

const inset = (host = document.documentElement) => host.style.getPropertyValue("--kb-height");
const liveInset = () => document.documentElement.style.getPropertyValue("--kb-live-height");

function emitNativeKeyboard(detail: {
  phase: "start" | "progress" | "end";
  heightDp: number;
  targetDp: number;
  open: boolean;
  animated: boolean;
}) {
  window.dispatchEvent(new CustomEvent("hushh-native-keyboard", { detail }));
}

const flushMicrotasks = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

function mockRect(el: HTMLElement, top: number, bottom: number) {
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
    x: 0, y: top, top, bottom, left: 0, right: 390, width: 390, height: Math.max(0, bottom - top), toJSON: () => ({}),
  } as DOMRect);
}

function mockScrollBox(el: HTMLElement, opts: { scrollHeight: number; clientHeight: number; scrollTop: number }) {
  let top = opts.scrollTop;
  Object.defineProperty(el, "scrollHeight", { configurable: true, value: opts.scrollHeight });
  Object.defineProperty(el, "clientHeight", { configurable: true, value: opts.clientHeight });
  Object.defineProperty(el, "scrollTop", { configurable: true, get: () => top, set: (v: number) => { top = v; } });
}

function createChatFixture() {
  const shell = document.createElement("div");
  shell.setAttribute("data-app-bottom-shell", "");
  shell.setAttribute("data-agent-dock-chat", "");
  shell.style.setProperty("--app-bottom-shell-keyboard-reservation", "80px");
  const stack = document.createElement("div");
  stack.setAttribute("data-bottom-shell-motion-stack", "");
  const slot = document.createElement("div");
  slot.setAttribute("data-bottom-shell-agent-slot", "");
  const dockComposer = document.createElement("div");
  dockComposer.setAttribute("data-agent-dock-composer", "");
  const textarea = document.createElement("textarea");
  dockComposer.appendChild(textarea);
  slot.appendChild(dockComposer);
  const navSlot = document.createElement("div");
  navSlot.setAttribute("data-bottom-shell-navigation-slot", "");
  const mask = document.createElement("div");
  mask.setAttribute("data-testid", "bottom-app-shell-mask-frame");
  stack.append(slot, navSlot);
  shell.append(stack, mask);

  const workspace = document.createElement("div");
  workspace.className = "agent-chat-workspace";
  workspace.setAttribute("data-agent-chat-route", "root");
  const transcript = document.createElement("div");
  transcript.setAttribute("role", "region");
  transcript.setAttribute("aria-label", "Agent conversation history");
  const innerCol = document.createElement("div");
  transcript.appendChild(innerCol);
  workspace.appendChild(transcript);

  document.body.append(shell, workspace);
  return {
    shell, stack, slot, navSlot, mask, textarea, workspace, transcript, innerCol,
    remove: () => { shell.remove(); workspace.remove(); },
  };
}

function keyboardFrame(phase: "start" | "progress" | "end", heightDp: number, open: boolean) {
  act(() => emitNativeKeyboard({ phase, heightDp, targetDp: open ? 378 : 0, open, animated: phase !== "end" }));
}

function createLongChatFixture() {
  setInnerHeight(891);
  const fx = createChatFixture();
  mockRect(fx.slot, 755, 811);
  mockRect(fx.innerCol, 80, 745);
  mockScrollBox(fx.transcript, { scrollHeight: 2000, clientHeight: 891, scrollTop: 1109 });
  return fx;
}

describe("KeyboardInsetManager on native", () => {
  beforeEach(() => {
    native.platform = "android";
    handlers.clear();
    delete window.__HUSHH_NATIVE_KEYBOARD_FORWARDER__;
    delete window.__HUSHH_NATIVE_KEYBOARD_ANIMATING__;
    delete window.__HUSHH_NATIVE_KEYBOARD_STATE__;
    delete window.__HUSHH_KB_OPEN__;
    delete window.__HUSHH_KB_HEIGHT_PX__;
    document.documentElement.style.removeProperty("--kb-height");
    document.documentElement.style.removeProperty("--kb-live-height");
    document.documentElement.classList.remove("kb-open", "kb-resizes");
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    setInnerHeight(768);
  });

  it.each(["hide", "focus", "detach", "inert", "unmount"])("cancels deferred form scrolling after %s invalidates its target", async (reason) => {
    const frames = new Map<number, FrameRequestCallback>();
    let sequence = 0;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => {
      frames.set(++sequence, callback); return sequence;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(id => { frames.delete(id); });
    const nextFrame = () => {
      const pending = [...frames.values()]; frames.clear();
      act(() => pending.forEach(callback => callback(0)));
    };
    const input = document.createElement("input");
    const scroll = vi.fn(); input.scrollIntoView = scroll;
    document.body.appendChild(input);
    try {
      await mount(); input.focus();
      act(() => handlers.get("keyboardWillShow")?.({ keyboardHeight: 336 }));
      nextFrame();
      if (reason === "hide") act(() => handlers.get("keyboardWillHide")?.({}));
      if (reason === "focus") input.blur();
      if (reason === "detach") input.remove();
      if (reason === "inert") input.setAttribute("inert", "");
      if (reason === "unmount") cleanup();
      nextFrame();
      expect(scroll).not.toHaveBeenCalled();
      if (reason !== "unmount") {
        // A fresh, connected focus still scrolls: the fix is not disabling
        // keyboard avoidance for normal-flow forms.
        input.removeAttribute("inert"); document.body.appendChild(input); input.focus();
        act(() => handlers.get("keyboardDidShow")?.({ keyboardHeight: 336 }));
        nextFrame(); nextFrame();
        expect(scroll).toHaveBeenCalledOnce();
      }
    } finally { input.remove(); }
  });

  it("publishes the whole keyboard when the web view keeps its size (iOS)", async () => {
    native.platform = "ios";
    setInnerHeight(844);
    await mount();
    act(() => handlers.get("keyboardWillShow")?.({ keyboardHeight: 336 }));
    expect(inset()).toBe("336px");
    expect(document.documentElement.classList.contains("kb-open")).toBe(true);
    expect(document.documentElement.classList.contains("kb-resizes")).toBe(false);
  });

  it.each(["rotation", "scene resize"])("does not count iOS %s as keyboard absorption", async (change) => {
    native.platform = "ios";
    setInnerHeight(1194);
    await mount();
    // Orientation can be published before its new window bounds. A shorter
    // scene window has no orientation event at all. Neither is keyboard resize.
    act(() => {
      if (change === "rotation") window.dispatchEvent(new Event("orientationchange"));
      setInnerHeight(834);
      window.dispatchEvent(new Event("resize"));
    });
    for (const event of ["keyboardWillShow", "keyboardDidShow"]) {
      act(() => handlers.get(event)?.({ keyboardHeight: 320 }));
      expect(inset()).toBe("320px");
      expect(document.documentElement.classList.contains("kb-open")).toBe(true);
      expect(document.documentElement.classList.contains("kb-resizes")).toBe(false);
    }
    // Resizing while the keyboard is already present must preserve the
    // plugin-reported overlap too; the fixed iOS WebView does not absorb it.
    act(() => {
      setInnerHeight(768);
      window.dispatchEvent(new Event("resize"));
    });
    expect(inset()).toBe("320px");
  });

  it("does not subtract the keyboard twice when the WebView already shrank for it (Android)", async () => {
    // The Galaxy S24 Ultra: 891 dp tall, the keyboard 384 dp, and the WebView
    // resized to 507 dp for it. The resize can land before the event.
    setInnerHeight(891);
    await mount();
    setInnerHeight(507);
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    act(() => handlers.get("keyboardDidShow")?.({ keyboardHeight: 384 }));
    expect(inset()).toBe("0px");
    // The keyboard is still open: the launcher steps aside and focused fields
    // scroll into view on kb-open, and kb-resizes names this platform.
    expect(document.documentElement.classList.contains("kb-open")).toBe(true);
    expect(document.documentElement.classList.contains("kb-resizes")).toBe(true);
  });

  it("coalesces WebView shrink and expansion with Android keyboard edges", async () => {
    vi.useFakeTimers();
    setInnerHeight(891);
    await mount();
    const write = vi.spyOn(document.documentElement.style, "setProperty");
    act(() => {
      handlers.get("keyboardWillShow")?.({ keyboardHeight: 384 });
      setInnerHeight(507);
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersToNextFrame();
    });
    expect(inset()).toBe("0px");
    expect(document.documentElement.classList.contains("kb-resizes")).toBe(true);
    act(() => {
      setInnerHeight(891);
      window.dispatchEvent(new Event("resize"));
      handlers.get("keyboardWillHide")?.({});
      vi.advanceTimersToNextFrame();
    });
    expect(document.documentElement.classList.contains("kb-open")).toBe(false);
    expect(write).not.toHaveBeenCalledWith("--kb-height", "384px");
  });

  it("corrects an unabsorbed inset when the resize lands in a later frame", async () => {
    vi.useFakeTimers();
    setInnerHeight(891);
    await mount();
    act(() => handlers.get("keyboardWillShow")?.({ keyboardHeight: 384 }));
    act(() => { vi.advanceTimersToNextFrame(); });
    expect(inset()).toBe("384px");
    setInnerHeight(507);
    act(() => {
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersToNextFrame();
    });
    expect(inset()).toBe("0px");
  });

  it("keeps the part of the keyboard the resize did not absorb", async () => {
    setInnerHeight(891);
    await mount();
    setInnerHeight(600);
    act(() => handlers.get("keyboardDidShow")?.({ keyboardHeight: 384 }));
    expect(inset()).toBe("93px");
  });

  it("does not publish an Android willShow after unmount", async () => {
    vi.useFakeTimers();
    await mount();
    act(() => handlers.get("keyboardWillShow")?.({ keyboardHeight: 336 }));
    cleanup();
    act(() => { vi.advanceTimersToNextFrame(); });
    expect(inset()).toBe("0px");
    expect(document.documentElement.classList.contains("kb-open")).toBe(false);
  });

  it("returns to zero on hide", async () => {
    setInnerHeight(844);
    await mount();
    act(() => handlers.get("keyboardWillShow")?.({ keyboardHeight: 336 }));
    act(() => handlers.get("keyboardWillHide")?.({}));
    expect(inset()).toBe("0px");
    expect(liveInset()).toBe("");
    expect(document.documentElement.classList.contains("kb-open")).toBe(false);
    expect(document.documentElement.classList.contains("kb-resizes")).toBe(false);
  });

  it("lifts ONLY One chat typing bar and transcript list mid-move with ZERO <html> or bottom-nav mutations, then settles once at END", async () => {
    const fx = createLongChatFixture();
    try {
      await mount();
      fx.textarea.focus();
      const rootStyle = vi.spyOn(document.documentElement.style, "setProperty");
      const rootToggle = vi.spyOn(document.documentElement.classList, "toggle");
      const rootAttr = vi.spyOn(document.documentElement, "setAttribute");

      act(() => {
        emitNativeKeyboard({ phase: "start", heightDp: 0, targetDp: 378, open: true, animated: true });
        emitNativeKeyboard({ phase: "progress", heightDp: 378, targetDp: 378, open: true, animated: true });
      });
      expect(rootStyle).not.toHaveBeenCalled();
      expect(rootToggle).not.toHaveBeenCalled();
      expect(rootAttr).not.toHaveBeenCalled();
      expect(fx.shell.getAttribute("data-kb-open")).toBeNull();
      expect(fx.navSlot.getAttribute("data-kb-open")).toBeNull();
      expect(fx.slot.getAttribute("data-kb-live")).toBe("open");
      expect(fx.slot.style.transition).toBe("none");
      expect(fx.slot.style.getPropertyValue("--kb-live-height")).toBe("378px");
      expect(fx.mask.style.getPropertyValue("--kb-live-height")).toBe("378px");
      expect(fx.innerCol.style.getPropertyValue("--kb-live-list-offset")).toBe("-296px");

      act(() => handlers.get("keyboardWillShow")?.({ keyboardHeight: 378 }));
      expect(rootStyle).not.toHaveBeenCalled();

      act(() => emitNativeKeyboard({ phase: "end", heightDp: 378, targetDp: 378, open: true, animated: false }));
      expect(rootStyle).toHaveBeenCalledTimes(1);
      expect(rootStyle).toHaveBeenCalledWith("--kb-height", "378px");
      expect(document.documentElement.classList.contains("kb-open")).toBe(true);
      expect(fx.slot.getAttribute("data-kb-live")).toBeNull();
      expect(fx.innerCol.getAttribute("data-kb-live")).toBeNull();
      expect(fx.transcript.scrollTop).toBe(1109 + 296);

      // Closing (even after blur): ZERO <html> writes mid-move, glides down, ONE write at END
      fx.textarea.blur();
      mockScrollBox(fx.transcript, { scrollHeight: 2296, clientHeight: 891, scrollTop: 1405 });
      rootStyle.mockClear(); rootToggle.mockClear(); rootAttr.mockClear();
      act(() => {
        emitNativeKeyboard({ phase: "start", heightDp: 378, targetDp: 0, open: false, animated: true });
        emitNativeKeyboard({ phase: "progress", heightDp: 180, targetDp: 0, open: false, animated: true });
      });
      expect(rootStyle).not.toHaveBeenCalled();
      expect(fx.slot.style.getPropertyValue("--kb-live-height")).toBe("180px");
      expect(parseFloat(fx.innerCol.style.getPropertyValue("--kb-live-list-offset"))).toBeGreaterThan(0);

      act(() => emitNativeKeyboard({ phase: "end", heightDp: 0, targetDp: 0, open: false, animated: false }));
      expect(rootStyle).toHaveBeenCalledTimes(1);
      expect(rootStyle).toHaveBeenCalledWith("--kb-height", "0px");
      expect(document.documentElement.classList.contains("kb-open")).toBe(false);
      expect(fx.slot.getAttribute("data-kb-live")).toBeNull();
      expect(fx.innerCol.getAttribute("data-kb-live")).toBeNull();
    } finally { fx.remove(); }
  });

  it("carries the transcript through both reversals and reveals once even without a final progress frame", async () => {
    const fx = createLongChatFixture();
    const offset = () => fx.innerCol.style.getPropertyValue("--kb-live-list-offset");
    try {
      await mount();
      fx.textarea.focus();
      keyboardFrame("start", 0, true);
      keyboardFrame("progress", 200, true);
      const rising = offset();
      expect(parseFloat(rising)).toBeLessThan(0);
      keyboardFrame("start", 200, false);
      expect(offset()).toBe(rising);
      keyboardFrame("progress", 150, false);
      const falling = offset();
      expect(parseFloat(falling)).toBeGreaterThan(parseFloat(rising));
      keyboardFrame("start", 150, true);
      expect(offset()).toBe(falling);
      keyboardFrame("progress", 220, true);
      expect(parseFloat(offset())).toBeLessThan(parseFloat(falling));
      keyboardFrame("end", 378, true);
      expect(fx.transcript.scrollTop).toBe(1109 + 296);
      expect(offset()).toBe("");

      mockScrollBox(fx.transcript, { scrollHeight: 2296, clientHeight: 891, scrollTop: 1405 });
      keyboardFrame("start", 378, false);
      keyboardFrame("progress", 210, false);
      const dropping = offset();
      expect(parseFloat(dropping)).toBeGreaterThan(0);
      keyboardFrame("start", 210, true);
      expect(offset()).toBe(dropping);
      keyboardFrame("end", 378, true);
      expect(fx.transcript.scrollTop).toBe(1405);
    } finally { fx.remove(); }
  });

  it("stops lifting and revealing the chat when a dialog takes focus mid-rise", async () => {
    const fx = createLongChatFixture();
    const dialog = document.createElement("div");
    dialog.dataset.slot = "dialog-content";
    const input = document.createElement("input");
    dialog.append(input);
    document.body.append(dialog);
    try {
      await mount();
      fx.textarea.focus();
      keyboardFrame("start", 0, true);
      keyboardFrame("progress", 150, true);
      expect(fx.innerCol.dataset.kbLive).toBe("open");
      input.focus();
      expect(fx.innerCol.dataset.kbLive).toBeUndefined();
      // The dialog moves on from here with the keyboard, not after it has settled.
      expect(inset(dialog)).toBe("378px");
      keyboardFrame("progress", 280, true);
      expect(fx.slot.dataset.kbLive).toBeUndefined();
      keyboardFrame("end", 378, true);
      expect(fx.transcript.scrollTop).toBe(1109);
      expect(inset(dialog)).toBe("378px");
    } finally { dialog.remove(); fx.remove(); }
  });

  it("hands the inset to the next form when the chat dock leaves mid-rise", async () => {
    const fx = createLongChatFixture();
    const input = document.createElement("input");
    document.body.append(input);
    try {
      await mount();
      fx.textarea.focus();
      keyboardFrame("start", 0, true);
      keyboardFrame("progress", 150, true);
      expect(inset()).not.toBe("378px");
      fx.remove();
      await act(async () => {});
      input.focus();
      expect(inset()).toBe("378px");
      keyboardFrame("progress", 280, true);
      keyboardFrame("end", 378, true);
      expect(inset()).toBe("378px");
    } finally { input.remove(); fx.remove(); }
  });

  it("keeps Circle threads out of the live Messages lift despite their shared composer dock", async () => {
    const fx = createChatFixture();
    fx.shell.removeAttribute("data-agent-dock-chat");
    fx.shell.dataset.messagesDock = "";
    const page = document.createElement("section");
    page.dataset.directMessagePage = "true";
    page.dataset.chatLane = "circles";
    page.dataset.chatOpen = "true";
    document.body.append(page);
    const circle = document.createElement("div");
    circle.dataset.circleChatComposer = "";
    fx.slot.querySelector("[data-agent-dock-composer]")!.append(circle);
    circle.append(fx.textarea);
    try {
      await mount();
      fx.textarea.focus();
      keyboardFrame("start", 0, true);
      keyboardFrame("progress", 200, true);
      expect(fx.slot.dataset.kbLive).toBeUndefined();
      expect(fx.mask.dataset.kbLive).toBeUndefined();
      keyboardFrame("end", 378, true);
      expect(inset()).toBe("378px");
    } finally { page.remove(); fx.remove(); }
  });

  it("does not lift short (unoccluded) or scrolled-up One chat lists off-screen during open", async () => {
    setInnerHeight(891);
    const fx = createChatFixture();
    mockRect(fx.slot, 755, 811);
    mockRect(fx.innerCol, 80, 240);
    mockScrollBox(fx.transcript, { scrollHeight: 891, clientHeight: 891, scrollTop: 0 });
    try {
      await mount();
      fx.textarea.focus();
      act(() => {
        emitNativeKeyboard({ phase: "start", heightDp: 0, targetDp: 378, open: true, animated: true });
        emitNativeKeyboard({ phase: "progress", heightDp: 378, targetDp: 378, open: true, animated: true });
      });
      expect(fx.slot.getAttribute("data-kb-live")).toBe("open");
      expect(fx.innerCol.getAttribute("data-kb-live")).toBeNull();
      act(() => {
        emitNativeKeyboard({ phase: "end", heightDp: 378, targetDp: 378, open: true, animated: false });
        emitNativeKeyboard({ phase: "end", heightDp: 0, targetDp: 0, open: false, animated: false });
      });

      mockRect(fx.innerCol, 80, 745);
      mockScrollBox(fx.transcript, { scrollHeight: 2000, clientHeight: 891, scrollTop: 509 });
      act(() => {
        emitNativeKeyboard({ phase: "start", heightDp: 0, targetDp: 378, open: true, animated: true });
        emitNativeKeyboard({ phase: "progress", heightDp: 378, targetDp: 378, open: true, animated: true });
      });
      expect(fx.innerCol.getAttribute("data-kb-live")).toBeNull();
      act(() => emitNativeKeyboard({ phase: "end", heightDp: 378, targetDp: 378, open: true, animated: false }));
      expect(fx.transcript.scrollTop).toBe(509);
    } finally { fx.remove(); }
  });

  it("lifts Messages thread typing bar and clips message list behind it, while ignoring Messages inbox search", async () => {
    setInnerHeight(891);
    const fx = createChatFixture();
    fx.shell.removeAttribute("data-agent-dock-chat");
    fx.shell.setAttribute("data-messages-dock", "");
    const form = document.createElement("form");
    fx.textarea.setAttribute("data-direct-message-composer-input", "true");
    form.appendChild(fx.textarea);
    fx.slot.querySelector("[data-agent-dock-composer]")!.appendChild(form);

    const dmPage = document.createElement("section");
    dmPage.setAttribute("data-direct-message-page", "true");
    dmPage.setAttribute("data-chat-lane", "people");
    dmPage.setAttribute("data-chat-open", "true");
    const inboxSearch = document.createElement("input");
    inboxSearch.type = "search";
    const list = document.createElement("div");
    list.setAttribute("data-testid", "direct-message-list");
    const bottomMarker = document.createElement("div");
    list.appendChild(bottomMarker);
    dmPage.append(inboxSearch, list);
    document.body.appendChild(dmPage);

    mockRect(fx.slot, 755, 811);
    mockRect(bottomMarker, 740, 745);
    mockScrollBox(list, { scrollHeight: 1600, clientHeight: 700, scrollTop: 900 });
    try {
      await mount();
      fx.textarea.focus();
      act(() => {
        emitNativeKeyboard({ phase: "start", heightDp: 0, targetDp: 378, open: true, animated: true });
        emitNativeKeyboard({ phase: "progress", heightDp: 378, targetDp: 378, open: true, animated: true });
      });
      expect(fx.slot.getAttribute("data-kb-live")).toBe("open");
      expect(list.getAttribute("data-kb-live")).toBe("open");
      expect(list.style.getPropertyValue("--kb-live-list-offset")).toBe("-296px");
      expect(list.style.getPropertyValue("--kb-live-list-clip-top")).toBe("296px");

      act(() => emitNativeKeyboard({ phase: "end", heightDp: 378, targetDp: 378, open: true, animated: false }));
      expect(list.getAttribute("data-kb-live")).toBeNull();
      expect(list.scrollTop).toBe(900 + 296);
      act(() => emitNativeKeyboard({ phase: "end", heightDp: 0, targetDp: 0, open: false, animated: false }));

      // Inbox search must NOT live-lift
      dmPage.setAttribute("data-chat-open", "false");
      form.setAttribute("data-direct-message-inbox-composer", "true");
      inboxSearch.focus();
      act(() => {
        emitNativeKeyboard({ phase: "start", heightDp: 0, targetDp: 378, open: true, animated: true });
        emitNativeKeyboard({ phase: "progress", heightDp: 200, targetDp: 378, open: true, animated: true });
      });
      expect(fx.slot.getAttribute("data-kb-live")).toBeNull();
      expect(list.getAttribute("data-kb-live")).toBeNull();
    } finally { fx.remove(); dmPage.remove(); }
  });

  it("NEVER live-lifts dialogs, request dialogs, sheets, voice typing, or bottom nav even when chat dock is mounted behind them", async () => {
    setInnerHeight(891);
    const fx = createChatFixture();
    const dialog = document.createElement("div");
    dialog.setAttribute("data-slot", "dialog-content");
    dialog.setAttribute("data-request-dialog", "true");
    const dialogInput = document.createElement("textarea");
    dialog.appendChild(dialogInput);
    const sheet = document.createElement("div");
    sheet.setAttribute("data-slot", "sheet-content");
    const fixedBar = document.createElement("div");
    fixedBar.setAttribute("data-agent-bar-shell", "");
    fixedBar.setAttribute("data-agent-bar-layout", "fixed");
    document.body.append(dialog, sheet, fixedBar);

    try {
      await mount();
      dialogInput.focus();
      act(() => {
        emitNativeKeyboard({ phase: "start", heightDp: 0, targetDp: 340, open: true, animated: true });
        emitNativeKeyboard({ phase: "progress", heightDp: 180, targetDp: 340, open: true, animated: true });
      });
      expect(inset(dialog)).toBe("340px");
      for (const el of [dialog, sheet, fixedBar, fx.shell, fx.stack, fx.slot, fx.navSlot]) {
        expect(el.getAttribute("data-kb-live")).toBeNull();
        expect(el.getAttribute("data-kb-open")).toBeNull();
      }
      act(() => emitNativeKeyboard({ phase: "end", heightDp: 340, targetDp: 340, open: true, animated: false }));
      expect(inset(dialog)).toBe("340px");

      dialogInput.blur();
      act(() => {
        emitNativeKeyboard({ phase: "start", heightDp: 340, targetDp: 0, open: false, animated: true });
        emitNativeKeyboard({ phase: "progress", heightDp: 120, targetDp: 0, open: false, animated: true });
      });
      expect(inset()).toBe("0px");
      expect(fx.slot.getAttribute("data-kb-live")).toBeNull();
      expect(dialog.getAttribute("data-kb-live")).toBeNull();
      act(() => emitNativeKeyboard({ phase: "end", heightDp: 0, targetDp: 0, open: false, animated: false }));

      // Voice typing inside chat dock keeps exact Dev rules (no live lift)
      const voiceTyping = document.createElement("div");
      voiceTyping.setAttribute("data-voice-mode", "typing");
      const voiceInput = document.createElement("textarea");
      voiceTyping.appendChild(voiceInput);
      fx.slot.appendChild(voiceTyping);
      voiceInput.focus();
      act(() => {
        emitNativeKeyboard({ phase: "start", heightDp: 0, targetDp: 340, open: true, animated: true });
        emitNativeKeyboard({ phase: "progress", heightDp: 200, targetDp: 340, open: true, animated: true });
      });
      expect(fx.shell.getAttribute("data-kb-open")).toBeNull();
      expect(fx.stack.getAttribute("data-kb-live")).toBeNull();
      expect(fx.slot.getAttribute("data-kb-live")).toBeNull();
    } finally { fx.remove(); dialog.remove(); sheet.remove(); fixedBar.remove(); }
  });

  it("handles lone END without START (animations off, height change, lone END close) and cleans up mid-animation route exit", async () => {
    setInnerHeight(891);
    const fx = createChatFixture();
    try {
      await mount();
      act(() => emitNativeKeyboard({ phase: "end", heightDp: 360, targetDp: 360, open: true, animated: false }));
      expect(inset()).toBe("360px");
      act(() => emitNativeKeyboard({ phase: "end", heightDp: 442, targetDp: 442, open: true, animated: false }));
      expect(inset()).toBe("442px");
      act(() => emitNativeKeyboard({ phase: "end", heightDp: 0, targetDp: 0, open: false, animated: false }));
      expect(inset()).toBe("0px");
      expect(document.documentElement.classList.contains("kb-open")).toBe(false);

      act(() => {
        emitNativeKeyboard({ phase: "start", heightDp: 0, targetDp: 378, open: true, animated: true });
        emitNativeKeyboard({ phase: "progress", heightDp: 200, targetDp: 378, open: true, animated: true });
      });
      expect(fx.slot.getAttribute("data-kb-live")).toBe("open");
      act(() => fx.shell.removeAttribute("data-agent-dock-chat"));
      await flushMicrotasks();
      expect(fx.slot.getAttribute("data-kb-live")).toBeNull();
      expect(fx.slot.style.getPropertyValue("--kb-live-height")).toBe("");
    } finally { fx.remove(); }
  });

  it("replays settled native keyboard state (including 0 / closed) on mount without interrupting an active animation", async () => {
    setInnerHeight(891);
    document.documentElement.classList.add("kb-open");
    document.documentElement.style.setProperty("--kb-height", "360px");
    window.__HUSHH_NATIVE_KEYBOARD_FORWARDER__ = true;
    window.__HUSHH_NATIVE_KEYBOARD_ANIMATING__ = false;
    window.__HUSHH_NATIVE_KEYBOARD_STATE__ = { phase: "end", heightDp: 0, targetDp: 0, open: false, animated: false };
    await mount();
    expect(inset()).toBe("0px");
    expect(document.documentElement.classList.contains("kb-open")).toBe(false);
    cleanup();

    window.__HUSHH_NATIVE_KEYBOARD_STATE__ = { phase: "end", heightDp: 372, targetDp: 372, open: true, animated: false };
    await mount();
    expect(inset()).toBe("372px");
    expect(document.documentElement.classList.contains("kb-open")).toBe(true);
    cleanup();

    document.documentElement.classList.remove("kb-open");
    document.documentElement.style.removeProperty("--kb-height");
    window.__HUSHH_NATIVE_KEYBOARD_ANIMATING__ = true;
    await mount();
    expect(inset()).toBe("");
    expect(document.documentElement.classList.contains("kb-open")).toBe(false);
  });

  it("keeps absorbed = 0 on rotation and split-screen when native forwarder is active", async () => {
    setInnerHeight(891);
    const fx = createChatFixture();
    try {
      await mount();
      setInnerHeight(412);
      act(() => {
        window.dispatchEvent(new Event("resize"));
        emitNativeKeyboard({ phase: "start", heightDp: 0, targetDp: 260, open: true, animated: true });
        emitNativeKeyboard({ phase: "progress", heightDp: 180, targetDp: 260, open: true, animated: true });
      });
      expect(fx.slot.style.getPropertyValue("--kb-live-height")).toBe("180px");
      act(() => emitNativeKeyboard({ phase: "end", heightDp: 260, targetDp: 260, open: true, animated: false }));
      expect(inset()).toBe("260px");
      expect(document.documentElement.classList.contains("kb-resizes")).toBe(false);

      setInnerHeight(380);
      act(() => {
        window.dispatchEvent(new Event("resize"));
        emitNativeKeyboard({ phase: "end", heightDp: 248, targetDp: 248, open: true, animated: false });
      });
      expect(inset()).toBe("248px");
      expect(document.documentElement.classList.contains("kb-resizes")).toBe(false);
    } finally { fx.remove(); }
  });

  it("prevents fallback close-time 378px bounce when legacy Android WebView expands before keyboardWillHide", async () => {
    vi.useFakeTimers();
    setInnerHeight(891);
    await mount();
    setInnerHeight(513);
    act(() => {
      window.dispatchEvent(new Event("resize"));
      handlers.get("keyboardDidShow")?.({ keyboardHeight: 378 });
    });
    expect(inset()).toBe("0px");
    expect(document.documentElement.classList.contains("kb-resizes")).toBe(true);
    setInnerHeight(891);
    act(() => {
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersToNextFrame();
    });
    expect(inset()).toBe("0px");
    expect(liveInset()).toBe("");
    expect(document.documentElement.classList.contains("kb-open")).toBe(false);
  });

  it("gives the height to the sheet being typed in and leaves the page behind it alone", async () => {
    document.body.insertAdjacentHTML("beforeend", `
      <div data-kb-fixture data-app-shell-root><input id="page-field" /><div data-slot="sheet-content"><input id="docked" /></div></div>
      <div data-kb-fixture data-slot="sheet-content" id="sheet"><input id="sheet-field" /></div>`);
    const field = (id: string) => document.getElementById(id) as HTMLInputElement;
    const sheet = document.getElementById("sheet")!;
    const height = () => sheet.style.getPropertyValue("--kb-height");
    try {
      await mount();
      const before = inset();
      field("sheet-field").focus();
      keyboardFrame("start", 0, true);
      expect([height(), inset()]).toEqual(["378px", before]);
      // Moving to the page keeps the sheet where it is, and both follow the close.
      field("page-field").focus();
      expect([height(), inset()]).toEqual(["378px", "378px"]);
      keyboardFrame("start", 378, false);
      expect([height(), inset()]).toEqual(["", "0px"]);
      // A panel docked inside the app is part of the page.
      field("docked").focus();
      keyboardFrame("start", 0, true);
      expect([height(), inset()]).toEqual(["", "378px"]);
      // A sheet that opens over the keyboard gets the height from its own frame,
      // and one that has gone never gets another.
      document.body.insertAdjacentHTML("beforeend", `<div data-kb-fixture data-slot="dialog-content" id="next" tabindex="-1"></div>`);
      field("sheet-field").focus();
      const next = document.getElementById("next")!;
      next.focus();
      expect([height(), next.style.getPropertyValue("--kb-height")]).toEqual(["378px", "378px"]);
      sheet.remove();
      keyboardFrame("start", 0, true);
      expect([height(), next.style.getPropertyValue("--kb-height")]).toEqual(["", "378px"]);
    } finally { document.querySelectorAll("[data-kb-fixture]").forEach(node => node.remove()); }
  });

  it("ends every page-wide keyboard rule in a name only its own element carries", () => {
    // The browser restyles whatever matches the last part of the selector.
    const selectors = [...readFileSync("app/globals.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "")
      .matchAll(/([^{}]*html[^{}]*\.kb-open[^{}]*)\{/g)].flatMap(match => match[1]!.split(/,(?![^()]*\))/));
    const broad = selectors.map(one => one.trim().split(/[\s>~+]+/).at(-1)!)
      .filter(last => /^(div|span|section|button|input|\*)\b/.test(last) || last === "*" || last.startsWith("[data-slot"));
    expect(broad).toEqual([]);
  });
});
