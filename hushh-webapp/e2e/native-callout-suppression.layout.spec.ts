import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { expect, test } from "./helpers/test";
import { stripAppFontFaces } from "./fixtures/product-font";

let css: string;
let guardBundle: string;

test.beforeAll(async () => {
  const root = process.cwd();
  const { compile } = await import("tailwindcss");
  const compiler = await compile(
    fs
      .readFileSync(path.join(root, "app/globals.css"), "utf8")
      .replace(/^@source\s+[^;]+;\s*$/gm, ""),
    {
      base: path.join(root, "app"),
      loadStylesheet: async (id, base) => {
        const file =
          id === "tailwindcss"
            ? path.join(root, "node_modules/tailwindcss/index.css")
            : id === "tw-animate-css"
              ? path.join(root, "node_modules/tw-animate-css/dist/tw-animate.css")
              : path.resolve(base, id);
        return { path: file, base: path.dirname(file), content: fs.readFileSync(file, "utf8") };
      },
    },
  );
  css = stripAppFontFaces(compiler.build(["select-text", "select-all", "select-none"]));
  const { transform } = await import("lightningcss");
  css = transform({
    filename: "native-callout-suppression.css",
    code: Buffer.from(css),
    minify: true,
  }).code.toString();

  const guardSource = fs.readFileSync(
    path.join(root, "lib/capacitor/native-callout-guard.ts"),
    "utf8",
  );
  const transpiled = ts.transpileModule(guardSource, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
  });
  guardBundle = `(() => { const exports = {}; const module = { exports }; ${transpiled.outputText}; window.__HushhNativeCalloutGuard = module.exports; })();`;
});

function fixtureMarkup(htmlClass: string) {
  return `<!doctype html>
<html class="${htmlClass}">
  <head>
    <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
    <style>${css}</style>
  </head>
  <body>
    <header id="top-header">
      <nav id="top-nav">
        <a id="nav-link" href="https://one.hussh.si">Home</a>
        <button id="nav-btn" type="button">Menu</button>
        <div id="tab-item" role="tab">Overview</div>
      </nav>
    </header>
    <main data-agent-chat-workspace="page">
      <section id="chrome-card">
        <h1 id="chrome-heading">Dashboard</h1>
        <p id="chrome-copy">Navigation summary chrome</p>
        <img id="chrome-img" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" width="32" height="32" alt="Icon" />
        <svg id="chrome-svg" width="24" height="24"><rect width="24" height="24" /></svg>
        <video id="chrome-video" width="32" height="32"></video>
      </section>

      <section id="editable-section">
        <input id="text-input" type="text" value="Editable input" />
        <input id="search-input" type="search" value="Search query" />
        <textarea id="composer-textarea">Draft message</textarea>
        <div id="contenteditable-box" contenteditable="true">Rich editable</div>
      </section>

      <section id="selectable-section">
        <p id="explicit-select-text" class="select-text">Explicit selectable text</p>
        <code id="explicit-select-all" class="select-all">JOIN-4829</code>
        <div data-vault-recovery-code><code id="recovery-code">rk_test_9911</code></div>
        <p id="revealed-secret" data-testid="secret-revealed-value">sk-revealed-secret</p>
        <div data-agent-code-block>
          <button id="copy-code-btn" type="button">Copy</button>
          <pre data-agent-code-scroll><code id="markdown-code">const ok = true;</code></pre>
        </div>
        <div data-agent-response-bubble id="assistant-reply">
          <p id="assistant-body">Assistant answer prose</p>
          <a id="assistant-link" href="https://example.com">Citation</a>
          <img id="assistant-img" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" width="24" height="24" alt="Preview" />
          <div id="wallet-protected" class="select-none">Protected card 4242</div>
        </div>
        <div data-one-chat-bubble="user" id="user-bubble">
          <span id="user-bubble-text">Prepare my morning plan.</span>
        </div>
        <div data-chat-bubble="true" id="dm-bubble">
          <span id="dm-bubble-text">Direct message bubble</span>
        </div>
        <div id="draggable-card" draggable="true">
          <img id="draggable-img" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" width="24" height="24" alt="Draggable" />
        </div>
      </section>
    </main>
  </body>
</html>`;
}

test("compiled native stylesheet suppresses -webkit-touch-callout on chrome/links/images and restores it on editable fields", () => {
  expect(css).toContain("-webkit-touch-callout:none");
  expect(css).toContain("-webkit-touch-callout:default");
  expect(css).toContain("html.native-ios");
  expect(css).toContain("html.native-android");
});

for (const platformClass of ["native-ios", "native-android"] as const) {
  test(`${platformClass}: blocks webpage callouts & chrome selection while preserving editable, selectable, and chat long-press flows`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.setContent(fixtureMarkup(platformClass));
    await page.addScriptTag({ content: guardBundle });

    const result = await page.evaluate(() => {
      const api = (window as unknown as {
        __HushhNativeCalloutGuard: {
          installNativeCalloutGuard: (doc?: Document) => () => void;
        };
      }).__HushhNativeCalloutGuard;

      let customLongPressTriggered = false;
      const dmBubble = document.getElementById("dm-bubble")!;
      dmBubble.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        customLongPressTriggered = true;
      });

      const uninstall = api.installNativeCalloutGuard(document);

      const userSelectOf = (id: string) => {
        const style = getComputedStyle(document.getElementById(id)!);
        return style.userSelect || style.getPropertyValue("-webkit-user-select");
      };

      const contextPreventedOf = (id: string) => {
        const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
        document.getElementById(id)!.dispatchEvent(event);
        return event.defaultPrevented;
      };

      const dragPreventedOf = (id: string) => {
        const event = new Event("dragstart", { bubbles: true, cancelable: true });
        document.getElementById(id)!.dispatchEvent(event);
        return event.defaultPrevented;
      };

      // Verify actual browser selection still works on selectable content in native shells.
      const selectTextOf = (id: string) => {
        const node = document.getElementById(id)!;
        const range = document.createRange();
        range.selectNodeContents(node);
        const selection = window.getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);
        return selection.toString().trim();
      };

      const snapshot = {
        chromeUserSelect: Object.fromEntries(
          [
            "top-header",
            "top-nav",
            "nav-link",
            "nav-btn",
            "tab-item",
            "chrome-card",
            "chrome-heading",
            "chrome-copy",
            "chrome-img",
            "chrome-svg",
            "chrome-video",
            "copy-code-btn",
            "assistant-link",
            "assistant-img",
            "wallet-protected",
            "dm-bubble",
          ].map((id) => [id, userSelectOf(id)]),
        ),
        selectableUserSelect: Object.fromEntries(
          [
            "text-input",
            "search-input",
            "composer-textarea",
            "contenteditable-box",
            "explicit-select-text",
            "recovery-code",
            "revealed-secret",
            "markdown-code",
            "assistant-body",
            "user-bubble-text",
          ].map((id) => [id, userSelectOf(id)]),
        ),
        selectAllUserSelect: userSelectOf("explicit-select-all"),
        suppressedContextMenu: Object.fromEntries(
          [
            "nav-link",
            "nav-btn",
            "tab-item",
            "chrome-heading",
            "chrome-img",
            "chrome-svg",
            "chrome-video",
            "copy-code-btn",
            "assistant-link",
            "assistant-img",
            "wallet-protected",
          ].map((id) => [id, contextPreventedOf(id)]),
        ),
        allowedContextMenu: Object.fromEntries(
          [
            "text-input",
            "search-input",
            "composer-textarea",
            "contenteditable-box",
            "explicit-select-text",
            "recovery-code",
            "revealed-secret",
            "markdown-code",
          ].map((id) => [id, contextPreventedOf(id)]),
        ),
        dmContextPrevented: contextPreventedOf("dm-bubble-text"),
        customLongPressTriggered,
        chromeImgDragPrevented: dragPreventedOf("chrome-img"),
        navLinkDragPrevented: dragPreventedOf("nav-link"),
        explicitDraggablePrevented: dragPreventedOf("draggable-img"),
        selectedExplicitText: selectTextOf("explicit-select-text"),
        selectedCodeText: selectTextOf("markdown-code"),
        selectedSecretText: selectTextOf("revealed-secret"),
        selectedUserBubbleText: selectTextOf("user-bubble-text"),
      };

      uninstall();
      return snapshot;
    });

    for (const [id, value] of Object.entries(result.chromeUserSelect)) {
      expect(value, `${platformClass}: expected user-select: none on #${id}`).toBe("none");
    }
    for (const [id, value] of Object.entries(result.selectableUserSelect)) {
      expect(value, `${platformClass}: expected user-select: text on #${id}`).toBe("text");
    }
    expect(result.selectAllUserSelect).toBe("all");

    for (const [id, prevented] of Object.entries(result.suppressedContextMenu)) {
      expect(prevented, `${platformClass}: expected contextmenu prevented on #${id}`).toBe(true);
    }
    for (const [id, prevented] of Object.entries(result.allowedContextMenu)) {
      expect(prevented, `${platformClass}: expected contextmenu allowed on #${id}`).toBe(false);
    }

    expect(result.dmContextPrevented).toBe(true);
    expect(result.customLongPressTriggered).toBe(true);
    expect(result.chromeImgDragPrevented).toBe(true);
    expect(result.navLinkDragPrevented).toBe(true);
    expect(result.explicitDraggablePrevented).toBe(false);

    expect(result.selectedExplicitText).toBe("Explicit selectable text");
    expect(result.selectedCodeText).toBe("const ok = true;");
    expect(result.selectedSecretText).toBe("sk-revealed-secret");
    expect(result.selectedUserBubbleText).toBe("Prepare my morning plan.");
  });
}

test("web browser keeps normal right-click and text selection without native classes", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.setContent(fixtureMarkup("light"));
  await page.addScriptTag({ content: guardBundle });

  const result = await page.evaluate(() => {
    const api = (window as unknown as {
      __HushhNativeCalloutGuard: {
        installNativeCalloutGuard: (doc?: Document) => () => void;
      };
    }).__HushhNativeCalloutGuard;
    const uninstall = api.installNativeCalloutGuard(document);

    const userSelectOf = (id: string) => {
      const style = getComputedStyle(document.getElementById(id)!);
      return style.userSelect || style.getPropertyValue("-webkit-user-select");
    };
    const contextPreventedOf = (id: string) => {
      const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      document.getElementById(id)!.dispatchEvent(event);
      return event.defaultPrevented;
    };

    const snapshot = {
      headingSelect: userSelectOf("chrome-heading"),
      copySelect: userSelectOf("chrome-copy"),
      linkContextPrevented: contextPreventedOf("nav-link"),
      imgContextPrevented: contextPreventedOf("chrome-img"),
      headingContextPrevented: contextPreventedOf("chrome-heading"),
    };
    uninstall();
    return snapshot;
  });

  expect(result.headingSelect).not.toBe("none");
  expect(result.copySelect).not.toBe("none");
  expect(result.linkContextPrevented).toBe(false);
  expect(result.imgContextPrevented).toBe(false);
  expect(result.headingContextPrevented).toBe(false);
});
