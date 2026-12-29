import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (relativePath: string) =>
  readFileSync(join(process.cwd(), relativePath), "utf8");

describe("Android KeyboardInsetForwarder native contract", () => {
  it("installs KeyboardInsetForwarder right after configureEdgeToEdgeSystemBars in MainActivity", () => {
    const mainActivity = read("android/app/src/main/java/com/hussh/app/MainActivity.kt");
    const edgeIdx = mainActivity.indexOf("configureEdgeToEdgeSystemBars()");
    const forwarderIdx = mainActivity.indexOf("KeyboardInsetForwarder.install(this, it)");
    expect(edgeIdx).toBeGreaterThan(-1);
    expect(forwarderIdx).toBeGreaterThan(edgeIdx);
  });

  it("prevents @capacitor/keyboard async KeyboardPlugin.load() from overwriting decorView callback", () => {
    const forwarder = read("android/app/src/main/java/com/hussh/app/KeyboardInsetForwarder.kt");
    expect(forwarder).toContain("DISPATCH_MODE_CONTINUE_ON_SUBTREE");
    expect(forwarder).toContain("ViewCompat.setWindowInsetsAnimationCallback(activity.window.decorView, this)");
    expect(forwarder).toContain("bridge?.execute { activity.runOnUiThread { attachWindowInsetsAnimationCallback() } }");
    expect(forwarder).toContain("val bottomPad = if (smoothIme) 0 else imeBottomPx");
  });

  it("adds a generation-checked post-next-drawn-frame fallback for Android 11 onPrepare cancellation (including 0)", () => {
    const forwarder = read("android/app/src/main/java/com/hussh/app/KeyboardInsetForwarder.kt");
    const body = forwarder.slice(
      forwarder.indexOf("override fun onPrepare("),
      forwarder.indexOf("override fun onStart("),
    );
    expect(body).toContain("animating = true");
    expect(body).toContain("awaitingStart = true");
    expect(body).toContain("val gen = ++prepareGeneration");
    expect(body).toContain("Choreographer.getInstance().postFrameCallback");
    expect(body).toContain("gen != prepareGeneration || !awaitingStart");
    expect(body).toContain("animating = false");
    expect(body).toContain("reconcileAndDispatchEnd(ViewCompat.getRootWindowInsets(container))");
    expect(body).toContain("flushPendingSafeAreaIfIdle()");
  });

  it("resets dispatch state ONCE on onPageCommitVisible and never drops queued END or interrupts animation on onPageLoaded", () => {
    const forwarder = read("android/app/src/main/java/com/hussh/app/KeyboardInsetForwarder.kt");
    expect(forwarder).toContain("override fun onPageCommitVisible(view: WebView, url: String)");
    expect(forwarder).toContain("override fun onPageLoaded(webView: WebView)");
    expect(forwarder).toContain("if (generation != dispatchGeneration || activity.isDestroyed) return@evaluateJavascript");

    const committedBody = forwarder.slice(
      forwarder.indexOf("private fun onDocumentCommitted("),
      forwarder.indexOf("private fun onDocumentLoaded("),
    );
    const loadedBody = forwarder.slice(
      forwarder.indexOf("private fun onDocumentLoaded("),
      forwarder.indexOf("private fun dispatchKeyboard("),
    );

    // Reset ONCE on navigation, replay settled state including 0
    expect(committedBody).toContain("resetDispatchStateForNavigation()");
    expect(committedBody).toContain("reconcileAndDispatchEnd(rootInsets)");
    expect(committedBody).not.toContain("if (open)");

    // onPageLoaded NEVER resets dispatch state, NEVER interrupts animating, preserves queued END, replays including 0
    expect(loadedBody).not.toContain("resetDispatchStateForNavigation()");
    expect(loadedBody).not.toContain("inFlight = false");
    expect(loadedBody).not.toContain("pending.clear()");
    expect(loadedBody).toContain("if (activity.isDestroyed || animating) return@runOnUiThread");
    expect(loadedBody).toContain("if (inFlight) return@runOnUiThread");
    expect(loadedBody).toContain("reconcileAndDispatchEnd(rootInsets)");

    // Mirrors settled state for KeyboardInsetManager subscribe replay
    expect(forwarder).toContain("window.__HUSHH_NATIVE_KEYBOARD_STATE__=d;");
    expect(forwarder).toContain("window.__HUSHH_NATIVE_KEYBOARD_ANIMATING__=false;");
    expect(forwarder).toContain("window.__HUSHH_NATIVE_KEYBOARD_ANIMATING__=true;");
  });

  it("keeps a queued END ahead of a reversal and defers rotation until the bridge drains", () => {
    const code = read("android/app/src/main/java/com/hussh/app/KeyboardInsetForwarder.kt");
    const dispatch = code.slice(code.indexOf("private fun dispatchKeyboard("));
    expect(dispatch).toMatch(/phase == Phase.PROGRESS && tail\?\.phase == Phase.PROGRESS &&\s+tail.open == open && tail.direction == direction\) \{\s+pending.removeLast\(\)/);
    expect(dispatch).toContain("pending.addLast(frame)");
    expect(dispatch).toContain("phase == Phase.END && !animating && pending.isEmpty()");
    expect(code).toContain("if (animating || inFlight || !hasPendingSafeArea) return");
    expect(dispatch).toContain("val next = pending.pollFirst()");
    expect(dispatch).toContain("if (next != null) sendKeyboardNow(next) else flushPendingSafeAreaIfIdle()");
  });

  it("buffers safe-area writes during active IME motion and flushes once at END/cancel while preserving cutout clearance", () => {
    const forwarder = read("android/app/src/main/java/com/hussh/app/KeyboardInsetForwarder.kt");
    expect(forwarder).toContain("WindowInsetsCompat.Type.displayCutout()");
    expect(forwarder).toContain("--app-native-safe-area-top");
    expect(forwarder).toContain("--safe-area-inset-top");

    const safeAreaBody = forwarder.slice(
      forwarder.indexOf("private fun handleSafeArea("),
      forwarder.indexOf("private fun installListeners("),
    );
    expect(safeAreaBody).toContain("if (smoothIme && (animating || inFlight || deferForCombinedEnd))");
    expect(safeAreaBody).toContain("hasPendingSafeArea = true");

    const onEndBody = forwarder.slice(
      forwarder.indexOf("override fun onEnd("),
      forwarder.indexOf("private fun buildSafeAreaBody("),
    );
    expect(onEndBody).toContain("flushPendingSafeAreaIfIdle()");
    expect(forwarder).toContain("consumePendingSafeAreaBody()");
    expect(forwarder).toContain("deferForCombinedEnd = willDispatchEnd");
  });
});

describe("Wave 397 v3 small-scope CSS & iOS preservation contract", () => {
  it("keeps dialogs, history drawer, voice typing, and bottom navigation on exact Dev rules with zero dialog translate", () => {
    const css = read("app/globals.css");

    // 1. Dialogs keep exact Dev margin-top rule and ZERO new translate/live/open arms
    const dialogStart = css.indexOf(
      'html.kb-open [data-slot="dialog-content"]:not([data-keyboard-anchor="bottom"]):not(.native-feature-page)',
    );
    expect(dialogStart).toBeGreaterThan(-1);
    const dialogRule = css.slice(dialogStart, css.indexOf("}", dialogStart) + 1);
    expect(dialogRule).toContain("margin-top: calc(var(--kb-height, 0px) / -2);");
    expect(dialogRule).not.toContain("translate:");
    expect(dialogRule).not.toContain("data-kb-live");
    expect(dialogRule).not.toContain("data-kb-open");

    // 2. Voice typing, history drawer, and bottom nav keep exact Dev rules
    expect(css).not.toContain("[data-kb-open=");
    expect(css).not.toContain("html.native-android.native-keyboard-inset [data-agent-history-drawer]");
    for (const marker of [
      'html.kb-open:not(.kb-resizes) [data-app-bottom-shell]:has([data-voice-mode="typing"])',
      'html.kb-open:not(.kb-resizes) [data-agent-bar-shell][data-agent-bar-layout="fixed"]:has([data-voice-mode="typing"])',
    ]) {
      const start = css.indexOf(marker);
      expect(start).toBeGreaterThan(-1);
      const block = css.slice(start, css.indexOf("}", start) + 1);
      expect(block).not.toContain("--kb-live-height");
      expect(block).not.toContain("data-kb-live");
    }

    // 3. iOS history drawer and transcript padding transitions stay intact
    const drawerStart = css.indexOf('html.native-keyboard-inset [data-agent-history-drawer][data-state="open"]');
    expect(drawerStart).toBeGreaterThan(-1);
    expect(css.slice(drawerStart, css.indexOf("}", drawerStart) + 1)).toContain(
      "transition-property: transform, translate, bottom, height, visibility !important;",
    );
    expect(css).toContain("transition: padding-bottom var(--kb-motion-duration) var(--kb-motion-curve);");

    // 4. Zero new page-wide html:has / body:has / :root:has selectors for kb-live/kb-open
    expect(css).not.toMatch(/(?:html|body|:root):has\([^)]*data-kb-/);

    // 5. When Wave 397 v3 globals.css diff is applied, verify scoped typing-bar + list rules,
    //    @property inherits: false registration, and zero new :has() selectors.
    if (css.includes('[data-kb-live="open"]')) {
      expect(css).toContain("@property --kb-live-height");
      expect(css).toContain("@property --kb-live-list-offset");
      expect(css).toContain("@property --kb-live-list-clip-top");
      expect(css).toContain("--kb-live-list-offset");
      expect(css).toContain('[data-testid="direct-message-list"][data-kb-live="open"]');
      expect(css).toContain(
        'html.native-keyboard-inset.kb-open:not(.kb-resizes):not([data-page-marks~="voice-typing"]) :is([data-agent-dock-chat], [data-messages-dock]):not([data-native-agent-dock])',
      );
      expect(css).not.toContain(':not(:has([data-voice-mode="typing"])) :is([data-bottom-shell-agent-slot]');
      // Registered @property --kb-live-height has initial-value: 0px, so never use it as a fallback wrapper for --kb-height
      expect(css).not.toContain("var(--kb-live-height, var(--kb-height");
    }
  });
});
