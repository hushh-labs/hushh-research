// @vitest-environment jsdom

import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  installNativeCalloutGuard,
  isEditableElement,
  isNativeShellDocument,
  shouldAllowNativeContextMenu,
  shouldPreventNativeDragStart,
} from "@/lib/capacitor/native-callout-guard";

function dispatchContextMenu(target: EventTarget): MouseEvent {
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

function dispatchDragStart(target: EventTarget): Event {
  const event = new Event("dragstart", { bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

describe("native callout suppression guard", () => {
  afterEach(() => {
    document.documentElement.classList.remove("native-ios", "native-android");
    document.body.innerHTML = "";
  });

  it.each(["native-ios", "native-android"] as const)(
    "suppresses browser contextmenu on chrome/links/images while preserving editable, selectable, and custom long-press surfaces (%s)",
    (platformClass) => {
      document.documentElement.classList.add(platformClass);
      expect(isNativeShellDocument(document)).toBe(true);

      document.body.innerHTML = `
        <header id="hdr"><nav><a id="nav-link" href="/one">One</a><button id="nav-btn">Tab</button></nav></header>
        <section id="card">
          <h2 id="card-title">Card heading</h2>
          <img id="avatar" src="/avatar.png" alt="Avatar" />
          <svg id="glyph"><path d="M0 0h10v10z" /></svg>
          <video id="clip"></video>
          <div role="tab" id="tab">Summary</div>
          <input id="text-input" type="text" value="hello" />
          <input id="search-input" type="search" value="query" />
          <input id="checkbox-input" type="checkbox" />
          <input id="button-input" type="button" value="Tap" />
          <textarea id="composer">draft</textarea>
          <textarea id="readonly-select" readonly class="select-text">selectable message</textarea>
          <div id="rich-editor" contenteditable="true">editable text</div>
          <p id="explicit-select" class="select-text">explicit selectable text</p>
          <code id="invite-code" class="select-all">ABCD-1234</code>
          <div data-vault-recovery-code><code id="recovery-code">rk_123456</code></div>
          <p data-testid="secret-revealed-value" id="secret-val">sk-live-secret</p>
          <div data-agent-code-block>
            <button id="code-copy-btn">Copy</button>
            <pre data-agent-code-scroll><code id="code-line">const x = 1;</code></pre>
          </div>
          <div data-agent-response-bubble id="assistant-reply">
            <p id="assistant-text">Assistant prose</p>
            <a id="assistant-link" href="https://example.com">Source</a>
            <img id="assistant-img" src="/chart.png" alt="Chart" />
            <div class="select-none" id="protected-card"><span>4242</span></div>
          </div>
          <div data-one-chat-bubble="user" id="one-user-bubble"><span id="one-user-text">My question</span></div>
          <div data-chat-bubble="true" id="dm-bubble"><span id="dm-text">Direct message</span></div>
          <div id="draggable-item" draggable="true"><img id="draggable-img" src="/pin.png" alt="Pin" /></div>
        </section>
      `;

      let customChatMenuOpened = false;
      const dmBubble = document.getElementById("dm-bubble")!;
      dmBubble.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        customChatMenuOpened = true;
      });

      const uninstall = installNativeCalloutGuard(document);
      try {
        // Non-editable UI chrome, links, images, media, and nested controls are suppressed.
        for (const id of [
          "hdr",
          "nav-link",
          "nav-btn",
          "card-title",
          "avatar",
          "glyph",
          "clip",
          "tab",
          "checkbox-input",
          "button-input",
          "code-copy-btn",
          "assistant-link",
          "assistant-img",
          "protected-card",
        ]) {
          const el = document.getElementById(id)!;
          expect(shouldAllowNativeContextMenu(el), `expected ${id} suppressed`).toBe(false);
          expect(dispatchContextMenu(el).defaultPrevented, `expected contextmenu prevented on ${id}`).toBe(true);
        }

        // Text nodes inside chrome are also suppressed.
        const headingText = document.getElementById("card-title")!.firstChild!;
        expect(dispatchContextMenu(headingText).defaultPrevented).toBe(true);

        // Editable controls remain completely untouched for Cut/Copy/Paste.
        for (const id of ["text-input", "search-input", "composer", "readonly-select", "rich-editor"]) {
          const el = document.getElementById(id)!;
          expect(isEditableElement(el), `expected ${id} editable`).toBe(true);
          expect(shouldAllowNativeContextMenu(el), `expected ${id} allowed`).toBe(true);
          expect(dispatchContextMenu(el).defaultPrevented, `expected contextmenu allowed on ${id}`).toBe(false);
        }

        // Explicitly selectable surfaces keep text selection usable.
        for (const id of [
          "explicit-select",
          "invite-code",
          "recovery-code",
          "secret-val",
          "code-line",
          "assistant-text",
          "one-user-text",
        ]) {
          const el = document.getElementById(id)!;
          expect(shouldAllowNativeContextMenu(el), `expected ${id} allowed`).toBe(true);
          expect(dispatchContextMenu(el).defaultPrevented, `expected contextmenu allowed on ${id}`).toBe(false);
        }

        // Custom chat message long-press handler runs before the document bubble guard.
        const dmEvent = dispatchContextMenu(document.getElementById("dm-text")!);
        expect(customChatMenuOpened).toBe(true);
        expect(dmEvent.defaultPrevented).toBe(true);

        // Browser drag ghosts are suppressed on non-draggable images/links, but explicit draggable items work.
        expect(shouldPreventNativeDragStart(document.getElementById("avatar"))).toBe(true);
        expect(dispatchDragStart(document.getElementById("avatar")!).defaultPrevented).toBe(true);
        expect(dispatchDragStart(document.getElementById("nav-link")!).defaultPrevented).toBe(true);
        expect(shouldPreventNativeDragStart(document.getElementById("draggable-img"))).toBe(false);
        expect(dispatchDragStart(document.getElementById("draggable-img")!).defaultPrevented).toBe(false);
      } finally {
        uninstall();
      }
    },
  );

  it("does not interfere with standard web browser right-click or drag behavior", () => {
    expect(isNativeShellDocument(document)).toBe(false);
    document.body.innerHTML = `
      <main>
        <a id="web-link" href="https://example.com">Docs</a>
        <img id="web-img" src="/hero.png" alt="Hero" />
        <p id="web-copy">Standard desktop copy</p>
      </main>
    `;

    const uninstall = installNativeCalloutGuard(document);
    try {
      expect(dispatchContextMenu(document.getElementById("web-link")!).defaultPrevented).toBe(false);
      expect(dispatchContextMenu(document.getElementById("web-img")!).defaultPrevented).toBe(false);
      expect(dispatchContextMenu(document.getElementById("web-copy")!).defaultPrevented).toBe(false);
      expect(dispatchDragStart(document.getElementById("web-img")!).defaultPrevented).toBe(false);
    } finally {
      uninstall();
    }
  });

  it("enforces native callout suppression across Capacitor config, iOS WKWebView, Android WebView, and providers", () => {
    const root = process.cwd();
    const capConfig = fs.readFileSync(path.join(root, "capacitor.config.ts"), "utf8");
    expect(capConfig).toContain("allowsLinkPreview: false");
    expect(capConfig).not.toContain("allowsLinkPreview: true");

    const iosController = fs.readFileSync(path.join(root, "ios/App/App/MyViewController.swift"), "utf8");
    expect(iosController).toContain("webView.allowsLinkPreview = false");
    expect(iosController).toContain("webView.allowsBackForwardNavigationGestures = false");
    expect(iosController).toContain("configuration.dataDetectorTypes = []");
    expect(iosController).toContain("contextMenuConfigurationForElement");
    expect(iosController).toContain("HushhNativeUIDelegateForwarder");

    const androidActivity = fs.readFileSync(
      path.join(root, "android/app/src/main/java/com/hussh/app/MainActivity.kt"),
      "utf8",
    );
    expect(androidActivity).toContain("NativeWebViewLongClickGuard.install(it)");

    const androidGuard = fs.readFileSync(
      path.join(root, "android/app/src/main/java/com/hussh/app/NativeWebViewLongClickGuard.kt"),
      "utf8",
    );
    expect(androidGuard).toContain("SRC_ANCHOR_TYPE");
    expect(androidGuard).toContain("IMAGE_TYPE");
    expect(androidGuard).toContain("SRC_IMAGE_ANCHOR_TYPE");
    expect(androidGuard).toContain("setOnLongClickListener");
    expect(androidGuard).toContain("setOnCreateContextMenuListener");

    const providers = fs.readFileSync(path.join(root, "app/providers.tsx"), "utf8");
    expect(providers).toContain("installNativeCalloutGuard");
  });
});
