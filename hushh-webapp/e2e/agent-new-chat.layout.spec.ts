import { expect, test, type Page } from "./helpers/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONNECTION_QUIET_MS } from "../lib/agent/agent-chat-slow-notice";
import { WAKE_LINE_FIRST } from "../lib/agent/use-rotating-wake-line";
import { AGENT_WAKE_MESSAGES } from "../lib/boot/boot-sequence";
import { productFontStyle, stripAppFontFaces } from "./fixtures/product-font";

let script: string;
let css: string;
let directory: string;
test.beforeAll(async () => {
  const root = process.cwd();
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-new-chat-"));
  const boundary = path.join(root, "e2e/fixtures/agent-new-chat-boundaries.tsx");
  await build({
    configFile: false, logLevel: "error", oxc: { jsx: { runtime: "automatic" } },
    plugins: [{ name: "new-chat-fixture-css", transform(source, id) {
      if (!id.includes("node_modules") && /\.[tj]sx?$/.test(id))
        for (const candidate of scanner.scanFiles([{ content: source, extension: "tsx" }])) candidates.add(candidate);
    } }],
    resolve: { alias: [
      ...["@/hooks/use-auth", "@/lib/firebase/auth-context", "@/lib/vault/vault-context", "@/lib/persona/persona-context",
        "@/lib/profile/gmail-connector-store",
        "@/lib/navigation/use-root-chat-deferred-ready", "@/lib/one-voice/readiness", "@/hooks/use-effective-avatar-url",
        "@/lib/agent/use-one-display-name", "@/lib/services/model-preference-service", "@/lib/agent/use-one-model-preference",
        "@/lib/services/auth-service", "./auth-service", "@/lib/firebase/config", "@/lib/firebase", "@/components/vault/vault-unlock-dialog", "next/navigation",
      ].map(find => ({ find: new RegExp(`^${find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`), replacement: boundary })),
      { find: "@hushh/morphy", replacement: root + "/packages/morphy/src" }, { find: "@", replacement: root },
    ] },
    define: { "process.env.NODE_ENV": JSON.stringify("production"), "process.env": "{}" },
    build: { outDir: directory, emptyOutDir: false, lib: { entry: path.join(root, "e2e/fixtures/agent-new-chat.tsx"), name: "NewChatFixture", formats: ["iife"], fileName: () => "fixture.js" } },
  });
  script = fs.readFileSync(path.join(directory, "fixture.js"), "utf8");
  const { compile } = await import("tailwindcss");
  const compiler = await compile(fs.readFileSync(path.join(root, "app/globals.css"), "utf8").replace(/^@source\s+[^;]+;\s*$/gm, ""), {
    base: path.join(root, "app"), loadStylesheet: async (id, base) => {
      const file = id === "tailwindcss" ? path.join(root, "node_modules/tailwindcss/index.css")
        : id === "tw-animate-css" ? path.join(root, "node_modules/tw-animate-css/dist/tw-animate.css") : path.resolve(base, id);
      return { path: file, base: path.dirname(file), content: fs.readFileSync(file, "utf8") };
    },
  });
  css = stripAppFontFaces(compiler.build([...candidates])) + productFontStyle()
    + fs.readdirSync(directory).filter(file => file.endsWith(".css")).map(file => fs.readFileSync(path.join(directory, file), "utf8")).join("\n");
}, 120_000);
test.afterAll(() => { if (directory) fs.rmSync(directory, { recursive: true, force: true }); });

for (const width of [375, 1440]) {
  test(`One dissolves both edges without masking the transcript at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 640 });
    await page.setContent(`<style>${css}</style>
      <section data-one-chat-split-section="true" data-agent-surface-mode="one" data-chat-header-layout="portrait" style="position:relative">
        <header class="agent-chat-header" data-one-centered-header="true"><button>Menu</button></header>
        <div data-one-transcript-viewport="true" data-infinity-scroll-active="true"
          style="height:640px;background:#c69658;--infinity-top-edge:1;--infinity-bottom-edge:1"></div>
        <form data-agent-chat-composer-form="embedded" style="position:absolute;inset:auto 0 0"><button type="button">Send</button></form>
      </section>`);
    const header = page.locator("header");
    const composerVeil = () => page.locator("form").evaluate(el => {
      const veil = getComputedStyle(el, "::before");
      return [veil.opacity, veil.pointerEvents];
    });
    // Like the top, the bottom dissolve shows only once content runs under it.
    expect(await composerVeil()).toEqual(["0", "none"]);
    const dim = () => header.evaluate(el => {
      const veil = getComputedStyle(el, "::before");
      return [veil.opacity, veil.backgroundImage, veil.pointerEvents];
    });
    expect((await dim())[0]).toBe("0");
    await page.locator("section").evaluate(el => {
      el.style.setProperty("--infinity-shell-top-edge", "1");
      el.style.setProperty("--infinity-shell-bottom-edge", "1");
    });
    for (const dark of [false, true]) {
      await page.evaluate(enabled => document.documentElement.classList.toggle("dark", enabled), dark);
      // The dissolve eases in over 180ms; read it once it has settled.
      await expect.poll(async () => (await dim())[0]).toBe("1");
      const [, gradient, pointerEvents] = await dim();
      // The page's own colour dissolves with no tint over it.
      const canvas = await header.evaluate(el => {
        const probe = document.createElement("i");
        probe.style.color = "var(--one-chat-canvas, var(--app-layout-surface))";
        el.append(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      });
      expect(gradient).toContain(`linear-gradient(${canvas} 0%`);
      expect(gradient.match(/linear-gradient\(/g)).toHaveLength(1);
      expect(pointerEvents).toBe("none");
      const mask = await page.locator("[data-one-transcript-viewport]").evaluate(el => getComputedStyle(el).maskImage);
      // The transcript itself is never faded. The header and composer dissolves
      // sit over it, so a mask here would double the fade.
      expect(mask).toBe("none");
      await expect.poll(composerVeil).toEqual(["1", "none"]);
      await page.locator("section").evaluate(el => {
        el.dataset.agentSurfaceMode = "puppy";
        el.style.setProperty("--infinity-puppy-top-edge", "0.5");
      });
      await expect.poll(async () => (await dim())[0]).toBe("0.5");
      await page.locator("section").evaluate(el => { el.dataset.agentSurfaceMode = "one"; });
      const box = await header.boundingBox();
      expect(box).toMatchObject({ x: 0, y: 0, width });
      await page.getByRole("button", { name: "Menu" }).click({ trial: true });
      await page.screenshot({ path: testInfo.outputPath(dark ? "dark.png" : "light.png") });
    }
  });

  test(`One keeps progress above the transcript until the first token at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    await page.clock.install();
    const pageErrors: string[] = [];
    // WebKit reports a read cut off by leaving the page as a page error. Allow
    // it only while this test is leaving; the same error on a live page fails.
    let leaving = false;
    page.on("pageerror", error => {
      if (!leaving || !/due to access control checks\.$/.test(error.message)) pageErrors.push(error.message);
    });
    const leave = async (navigate: () => Promise<unknown>) => {
      leaving = true;
      try { await navigate(); } finally { leaving = false; }
    };
    const openChat = () => leave(() => page.goto("http://localhost/new-chat-fixture?vault=1&typing=1"));
    const threadId = "00000000-0000-4000-8000-000000000001";
    const runId = "typing-proof-run";
    const answerId = "typing-proof-answer";
    let savedTurn: { prompt: string; answer: string } | undefined;

    // Keep the real stream client and turn lifecycle. The fixture controls only
    // when bytes arrive at the same-origin endpoint.
    await page.addInitScript(({ threadId, runId }) => {
      const realFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input, location.href);
        if (init?.method !== "POST" || url.pathname !== "/api/one/agent-chat") {
          return realFetch(input, init);
        }
        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            const frame = (event: Record<string, unknown>) => {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
            };
            const onFrame = (event: Event) => {
              const detail = (event as CustomEvent<Record<string, unknown>>).detail;
              frame(detail);
              if (detail.type === "RUN_FINISHED") {
                window.removeEventListener("fixture-chat-frame", onFrame);
                controller.close();
              }
            };
            window.addEventListener("fixture-chat-frame", onFrame, { signal: init.signal ?? undefined });
            document.documentElement.dataset.fixtureChatStream = "open";
            frame({ type: "RUN_STARTED", threadId, runId });
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      };
    }, { threadId, runId });

    await page.route("http://localhost/**", route => {
      const url = new URL(route.request().url());
      const json = (payload: unknown) => route.fulfill({ json: payload });
      if (url.pathname === "/new-chat-fixture") return route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><div id="root"></div><script>${script.replace(/<\/script/gi, "<\\/script")}</script>`,
      });
      if (url.pathname === "/api/one/personal-agent/status") return json({ hostingMode: "shared" });
      if (url.pathname.startsWith("/api/one/agent-chat/conversations/")) {
        return json({ conversations: savedTurn ? [{
          id: threadId, title: "Typing proof", is_main_chat: false, status: "active", message_count: 2, updated_at: new Date().toISOString(),
        }] : [] });
      }
      if (url.pathname === `/api/one/agent-chat/history/${threadId}` && savedTurn) {
        const created_at = new Date().toISOString();
        return json({
          conversation_id: threadId,
          messages: [
            { id: "typing-proof-prompt", role: "user", content: savedTurn.prompt },
            { id: answerId, role: "assistant", content: savedTurn.answer },
          ].map(message => ({ ...message, conversation_id: threadId, status: "complete", created_at })),
          turn: { pending: false },
        });
      }
      const asset = url.pathname === "/_next/image" ? url.searchParams.get("url") : url.pathname;
      if (asset?.startsWith("/one-presence/")) {
        const file = path.resolve(process.cwd(), "public", `.${asset}`);
        if (file.startsWith(path.join(process.cwd(), "public/one-presence/")) && fs.existsSync(file)) {
          return route.fulfill({
            body: fs.readFileSync(file),
            contentType: file.endsWith(".webm")
              ? "video/webm"
              : file.endsWith(".mov")
                ? "video/quicktime"
                : file.endsWith(".png")
                  ? "image/png"
                  : "image/webp",
          });
        }
      }
      return json({});
    });

    const transcript = page.getByRole("region", { name: "Agent conversation history" });
    const indicator = transcript.getByTestId("one-thinking-indicator");
    const dots = indicator.locator(".one-typing-rhythm-dot");
    const subtitle = page.getByTestId("agent-chat-header-status");
    const mascot = page.locator('[data-agent-chat-header-region="identity"] [data-one-presence-state]');
    const emit = (...events: Record<string, unknown>[]) => page.evaluate(frames => {
      for (const detail of frames) window.dispatchEvent(new CustomEvent("fixture-chat-frame", { detail }));
    }, events);

    const assertPending = async (label: string, phase: string) => {
      await expect(indicator).toHaveAccessibleName(label);
      await expect(indicator).toHaveAttribute("data-turn-phase", phase);
      await expect(dots).toHaveCount(3);
      await expect(dots.first()).toBeVisible();
      await expect(subtitle).toHaveText(label);
      await expect(subtitle.locator(":scope > span")).toHaveCSS("opacity", "1");
      const assistant = transcript.locator('[data-message-role="assistant"]').last();
      // The clipped phase remains available through the live region above.
      expect(await assistant.evaluate(node => {
        const copy = node.cloneNode(true) as HTMLElement;
        copy.querySelectorAll(".sr-only").forEach(label => label.remove());
        return copy.textContent?.trim();
      })).toBe("");
    };

    const scenarios = [
      { name: "simple", prompt: "What is a comet?" },
      { name: "finance", prompt: "Which stock would fit my investing goals?", tool: "finance", label: "Checking your finances…" },
      { name: "gmail", prompt: "Find my latest email about the workshop", tool: "ask_email_agent", label: "Checking your Gmail…" },
      { name: "calendar", prompt: "What is on my calendar today?", tool: "calendar_events", label: "Reading your Calendar…" },
    ];
    for (const { name, prompt, tool, label } of scenarios) {
      await openChat();
      const dock = page.getByTestId("agent-chat-composer");
      await expect(dock).toBeVisible();
      const bounds = (await dock.boundingBox())!;
      expect(Math.abs(bounds.x + bounds.width / 2 - width / 2)).toBeLessThanOrEqual(1);
      await page.getByRole("textbox", { name: "Message One" }).fill(prompt);
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      expect(pageErrors).toEqual([]);
      await expect(page.locator("html")).toHaveAttribute("data-fixture-chat-stream", "open");
      await assertPending("Thinking…", "thinking");
      await expect(mascot.locator("video").first()).toBeAttached();
      if (name === "simple") {
        expect(await dots.evaluateAll(nodes => nodes.map(node => getComputedStyle(node).animationDelay)))
          .toEqual(["0s", "0.16s", "0.32s"]);
        await page.screenshot({ path: testInfo.outputPath("simple-thinking.png") });
        await page.emulateMedia({ reducedMotion: "reduce" });
        await expect(dots.first()).toHaveCSS("animation-name", "none");
        await page.emulateMedia({ reducedMotion: "no-preference" });
      }
      const toolCallId = `${name}-tool`;
      if (tool && label) {
        await emit({ type: "TOOL_CALL_START", toolCallId, toolCallName: tool });
        await assertPending(label, "working");
        await page.screenshot({ path: testInfo.outputPath(`${name}-waiting.png`) });
      }
      if (name === "finance") {
        await page.clock.fastForward(CONNECTION_QUIET_MS + 1000);
        await assertPending("Reconnecting to One…", "reconnecting");
        await page.screenshot({ path: testInfo.outputPath("finance-reconnecting.png") });
      }

      const firstToken = "Here is what I found.";
      const tail = name === "simple"
        ? " A comet is a small body of ice and dust that travels around the Sun.".repeat(70)
        : " This is the complete fixture answer.";
      const pendingRow = transcript.locator('[data-message-role="assistant"]').last();
      await expect(pendingRow).toHaveCSS("transform", "none");
      const pendingY = (await pendingRow.boundingBox())!.y;
      await emit(
        { type: "TEXT_MESSAGE_START", messageId: answerId, role: "assistant" },
        { type: "TEXT_MESSAGE_CONTENT", messageId: answerId, delta: firstToken },
      );
      await expect(transcript.getByText(firstToken, { exact: true })).toBeVisible();
      await expect(indicator).toHaveCount(0);
      await expect(subtitle).toHaveText(name === "finance" ? "Writing finance review…" : "Writing…");
      await expect(pendingRow.locator("[data-agent-streaming-cursor]")).toHaveCount(1);
      await expect(subtitle.locator(":scope > span")).toHaveCSS("opacity", "1");
      expect(Math.abs((await pendingRow.boundingBox())!.y - pendingY)).toBeLessThanOrEqual(2);
      if (name === "simple" || name === "finance") {
        await page.screenshot({ path: testInfo.outputPath(`${name}-writing.png`) });
      }

      await emit(
        ...(tool ? [{ type: "TOOL_CALL_RESULT", toolCallId, messageId: `${name}-result`, role: "tool", content: "{}" }] : []),
        { type: "TEXT_MESSAGE_CONTENT", messageId: answerId, delta: tail },
        { type: "TEXT_MESSAGE_END", messageId: answerId },
      );
      // The text ends before final cards and the durable turn receipt.
      await expect(transcript.getByText(firstToken + tail, { exact: true })).toBeVisible();
      await expect(pendingRow.locator('[data-agent-streaming-cursor]')).toHaveCount(0);
      await expect(indicator).toHaveCount(0);
      await expect(subtitle).toHaveText("Finishing…");
      await expect(subtitle.locator(".animate-spin")).toHaveCount(0);
      await expect(pendingRow.locator("[data-agent-streaming]")).toHaveCount(1);
      if (name === "simple") await page.screenshot({ path: testInfo.outputPath("text-settled.png") });
      await emit({ type: "RUN_FINISHED", threadId, runId });
      await expect(subtitle).toHaveText("Ready");
      await expect(indicator).toHaveCount(0);
      if (name === "simple") {
        // Scroll a real prompt behind the header. The edge engine should
        // darken only the overlay, never punch a hole in the transcript.
        await page.clock.fastForward(1_000);
        const promptBox = transcript.getByText(prompt, { exact: true });
        // The virtual clock does not deliver native scroll events. Sample at the
        // first real event, after the document capture listener has run.
        const edge = await promptBox.evaluate(el => {
          const region = el.closest('[role="region"]')!;
          const header = document.querySelector(".agent-chat-header")!;
          return new Promise<number>(resolve => {
            region.addEventListener("scroll", () => {
              resolve(Number(getComputedStyle(header, "::before").opacity));
            }, { once: true });
            region.scrollTop += el.getBoundingClientRect().top - 24;
          });
        });
        await expect(page.locator("[data-one-transcript-viewport]")).toHaveAttribute("data-infinity-scroll-active", "true");
        // The first scroll event can land before the 180ms ease-in begins.
        expect(edge).toBeGreaterThanOrEqual(0);
        await expect.poll(() => page.locator(".agent-chat-header").evaluate(
          header => Number(getComputedStyle(header, "::before").opacity),
        )).toBeGreaterThan(0);
        expect((await promptBox.boundingBox())!.y).toBeCloseTo(24, -1);
        for (const theme of ["light", "dark"]) {
          await page.evaluate(theme => document.documentElement.classList.toggle("dark", theme === "dark"), theme);
          await page.screenshot({ animations: "disabled", path: testInfo.outputPath(`chat-edge-${theme}.png`) });
        }
      }
      if (name === "calendar") {
        savedTurn = { prompt, answer: firstToken + tail };
        await leave(() => page.reload());
        await page.getByRole("button", { name: "Open chat history", exact: true }).click();
        await page.getByRole("button", { name: /^Typing proof\b/ }).click();
        await expect(transcript.getByText(savedTurn.answer, { exact: true })).toBeVisible();
        await expect(pendingRow).toHaveAttribute("data-message-status", "done");
        await expect(pendingRow.getByRole("status")).toHaveCount(0);
        await expect(indicator).toHaveCount(0);
        await page.screenshot({ path: testInfo.outputPath("finished-reload.png") });
      }
    }
    // Replacing an unanswered turn owns one Stop receipt. The old turn must
    // not insert a retryable assistant error in front of the new question.
    {
      const path = "**/agent-chat/runs/*/stop";
      const queue = width === 1440;
      if (queue) await page.evaluate(() => {
        localStorage.setItem("CapacitorStorage.hushh_settings", JSON.stringify({ queueWhileReplying: true }));
      });
      let stops = 0;
      await page.route(path, route => {
        stops++;
        return route.fulfill({ json: { stopped: true, returned: [] } });
      });
      await openChat();
      // Fresh entry opens Main. Explicitly select the saved secondary chat
      // before replacing its next reply, just as after the reload above.
      await page.getByRole("button", { name: "Open chat history", exact: true }).click();
      await page.getByRole("button", { name: /^Typing proof\b/ }).click();
      await expect(transcript.getByText(savedTurn!.answer, { exact: true })).toBeVisible();
      const replies = transcript.locator('[data-message-role="assistant"]');
      await expect(replies).toHaveCount(1);
      const composer = page.getByRole("textbox", { name: "Message One" });
      await composer.fill("Start a draft.");
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      await expect(indicator).toBeVisible();
      await composer.fill("Use a shorter outline.");
      const override = page.getByTestId("agent-chat-send-immediately");
      if (queue) {
        await expect(page.getByTitle("Queue message (Enter)")).toBeVisible();
        await override.click();
      } else {
        await expect(override).toHaveCount(0);
        await page.getByTitle("Send immediately (Enter)").click();
      }
      await expect.poll(() => stops).toBe(1);
      await expect(transcript.getByText("Use a shorter outline.", { exact: true })).toHaveCount(1, { timeout: 1_000 });
      await expect(transcript.getByText(/Stopped|Try again/i)).toHaveCount(0);
      await expect(replies).toHaveCount(2);
      await expect(indicator).toBeVisible();
      await emit(
        { type: "TEXT_MESSAGE_START", messageId: "replacement", role: "assistant" },
        { type: "TEXT_MESSAGE_CONTENT", messageId: "replacement", delta: "Short outline." },
        { type: "TEXT_MESSAGE_END", messageId: "replacement" },
        { type: "RUN_FINISHED", threadId, runId },
      );
      await expect(transcript.getByText("Short outline.", { exact: true })).toHaveCount(1);
      await expect(replies).toHaveCount(2);
      await expect(subtitle).toHaveText("Ready");
      await expect(transcript.getByText(/Stopped|Try again/i)).toHaveCount(0);
      if (await page.evaluate(() => matchMedia("(hover: hover) and (pointer: fine) and (min-width: 640px)").matches)) {
        // The pointer layout exposes regeneration in the reply block's menu.
        const latest = replies.last();
        await latest.getByText("Short outline.", { exact: true }).hover();
        await latest.getByRole("button", { name: /^More actions for / }).click();
        const regenerate = page.getByRole("button", { name: "Regenerate", exact: true });
        await expect(regenerate).toHaveCount(1);
        await expect(regenerate).toBeEnabled();
        await page.keyboard.press("Escape");
      } else {
        await expect(transcript.getByRole("button", { name: "Regenerate response" })).toHaveCount(1);
      }
      expect(stops).toBe(1);
      if (queue) await page.evaluate(() => localStorage.removeItem("CapacitorStorage.hushh_settings"));
      await page.unroute(path);
    }
    // Do not send RUN_FINISHED. A forced reader close must not issue a
    // second Stop, including after an acknowledgement or a service failure.
    for (const acknowledged of [true, false]) {
      const path = "**/agent-chat/runs/*/stop";
      const stops: string[] = [];
      await page.route(path, route => {
        stops.push(route.request().method());
        return acknowledged
          ? route.fulfill({ json: { stopped: true, returned: [] } })
          : route.fulfill({ status: 503, json: { detail: "Unavailable" } });
      });
      await openChat();
      await page.getByRole("textbox", { name: "Message One" }).fill("Name one shape.");
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      await expect(indicator).toBeVisible();
      await page.getByRole("button", { name: "Stop One", exact: true }).click();
      if (acknowledged) {
        await expect(transcript.getByText("Stopped.", { exact: true })).toBeVisible();
      } else {
        await expect(transcript.getByText(/Could not confirm that One stopped/)).toBeVisible();
        await expect(transcript.getByText("Stopped.", { exact: true })).toHaveCount(0);
        await expect(transcript.getByRole("button", { name: /try again/i })).toHaveCount(0);
      }
      await page.clock.fastForward(2_000);
      await expect(indicator).toHaveCount(0);
      expect(stops).toEqual(["POST"]);
      await page.unroute(path);
    }
    expect(pageErrors).toEqual([]);
  });
}

test("owner AI identifies its provider in the header and a sheet-sized frame", async ({ page }) => {
  await page.route("http://localhost/**", async route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/new-chat-fixture") return route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><div id="root"></div><script>${script.replace(/<\/script/gi, "<\\/script")}</script>`,
    });
    if (url.pathname.startsWith("/one-presence/")) {
      const file = path.resolve(process.cwd(), "public", `.${url.pathname}`);
      if (file.startsWith(path.join(process.cwd(), "public/one-presence/")) && fs.existsSync(file))
        return route.fulfill({
          body: fs.readFileSync(file),
          contentType: file.endsWith(".wasm")
            ? "application/wasm"
            : file.endsWith(".riv")
              ? "application/octet-stream"
              : file.endsWith(".webm")
                ? "video/webm"
                : file.endsWith(".mov")
                  ? "video/quicktime"
                  : file.endsWith(".png")
                    ? "image/png"
                    : "image/webp",
        });
    }
    return route.fulfill({ contentType: "application/json", body: "{}" });
  });
  const label = "One's AI: Azure AI · a-long-private-deployment-name";
  await page.setViewportSize({ width: 768, height: 844 });
  await page.goto("http://localhost/new-chat-fixture?model=1");
  const headerModel = page.getByRole("group", { name: label });
  await expect(headerModel).toBeVisible();
  const headerBox = (await headerModel.boundingBox())!;
  expect(headerBox.x + headerBox.width).toBeLessThanOrEqual(768);
  await page.setViewportSize({ width: 393, height: 844 });
  await page.goto("http://localhost/new-chat-fixture?model_frame=1");
  const sheetModel = page.getByRole("group", { name: label });
  await expect(sheetModel).toBeVisible();
  const modelText = sheetModel.getByText("Azure AI · a-long-private-deployment-name");
  expect(await modelText.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
});

test("a locked owner keeps the draft on this device", async ({ page }) => {
  const turns: string[] = [];
  await page.route("http://localhost/**", route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === "/new-chat-fixture") return route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><meta charset="utf-8"><style>${css}</style><div id="root"></div><script>${script.replace(/<\/script/gi, "<\\/script")}</script>`,
    });
    if (request.method() === "POST" && url.pathname.includes("agent-chat")) turns.push(url.pathname);
    return route.fulfill({ json: {} });
  });
  await page.goto("http://localhost/new-chat-fixture?typing=1");
  await page.getByRole("textbox", { name: "Message One" }).fill("Keep this private");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect(page.getByText(/what you type stays on this device/i)).toBeVisible();
  await expect(page.getByRole("button", { name: "Unlock vault", exact: true })).toBeVisible();
  expect(turns).toEqual([]);
});

for (const [width, anonymous, entry] of [[393, false, "Create new chat"], [768, true, "Start new chat"], [1440, false, "Start new chat"]] as const) {
  test(`new chat resets and recovers after a failed turn at ${width}px (anonymous=${anonymous})`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    let turns = 0;
    let finishFirst: (() => void) | undefined;
    const history: string[] = [];
    await page.route("http://localhost/**", async route => {
      const url = new URL(route.request().url());
      if (url.pathname === "/new-chat-fixture") return route.fulfill({ contentType: "text/html; charset=utf-8", body: `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><div id="root"></div><script>${script.replace(/<\/script/gi, "<\\/script")}</script>` });
      if (url.pathname === "/api/one/personal-agent/status" && route.request().method() === "GET")
        return route.fulfill({ contentType: "application/json", body: JSON.stringify({ hostingMode: "shared" }) });
      if (url.pathname === "/api/one/agent-chat" && route.request().method() === "POST") {
        const body = route.request().postDataJSON();
        const turn = ++turns;
        if (turn === 1) await new Promise<void>(resolve => { finishFirst = resolve; });
        const events = [
          { type: "RUN_STARTED", threadId: body.threadId, runId: `run-${turn}` },
          ...(turn === 1 ? [{ type: "RUN_ERROR", code: "TEMPORARILY_UNAVAILABLE", message: "Please try again." }]
            : [{ type: "TEXT_MESSAGE_START", messageId: `answer-${turn}`, role: "assistant" },
              { type: "TEXT_MESSAGE_CONTENT", messageId: `answer-${turn}`, delta: "Ready for your new question." },
              { type: "TEXT_MESSAGE_END", messageId: `answer-${turn}` },
              { type: "RUN_FINISHED", threadId: body.threadId, runId: `run-${turn}` }]),
        ];
        return route.fulfill({ contentType: "text/event-stream", body: events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") });
      }
      if (/agent-chat\/conversations|agent-chat\/history/.test(url.pathname)) history.push(url.pathname);
      const asset = url.pathname === "/_next/image" ? url.searchParams.get("url") : url.pathname;
      if (asset?.startsWith("/one-presence/")) {
        const file = path.resolve(process.cwd(), "public", `.${asset}`);
        if (file.startsWith(path.join(process.cwd(), "public/one-presence/")) && fs.existsSync(file))
          return route.fulfill({
            body: fs.readFileSync(file),
            contentType: file.endsWith(".wasm")
              ? "application/wasm"
              : file.endsWith(".riv")
                ? "application/octet-stream"
                : file.endsWith(".webm")
                  ? "video/webm"
                  : file.endsWith(".mov")
                    ? "video/quicktime"
                    : file.endsWith(".png")
                      ? "image/png"
                      : "image/webp",
          });
      }
      return route.fulfill({ contentType: "application/json", body: "{}" });
    });
    await page.goto(`http://localhost/new-chat-fixture?typing=1&vault=${anonymous ? 0 : 1}&anonymous=${anonymous ? 1 : 0}&long=${width === 393 ? 1 : 0}`);
    if (!anonymous) {
      const greeting = page.getByRole("heading", { name: width === 393 ? /^Hi Alexandria/ : "Hi Test" });
      await expect(greeting).toBeVisible();
      const greetingStyle = await greeting.evaluate((node) => {
        const style = getComputedStyle(node);
        return { size: style.fontSize, weight: style.fontWeight, line: style.lineHeight };
      });
      expect(greetingStyle).toEqual({
        size: width < 760 ? "26px" : "36px",
        weight: "700",
        line: width < 760 ? "37px" : "51px",
      });
      await expect(page.locator('[data-agent-chat-header-region="identity"] [data-agent-chat-name]')).toHaveText("One");
      await page.screenshot({ path: testInfo.outputPath("chat-welcome.png"), animations: "disabled" });
      if (width === 393) {
        // Browser zoom halves the effective CSS layout width. Keep height
        // stable here so this tests wrapping and horizontal clearance.
        await page.setViewportSize({ width: 196, height: 844 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
        await expect(page.getByRole("textbox", { name: "Message One" })).toBeVisible();
        await page.getByRole("region", { name: "Agent conversation history" }).evaluate((node) => { node.scrollTop = node.scrollHeight; });
        const lastSuggestion = (await page.getByTestId("agent-chat-suggestions").getByRole("button").last().boundingBox())!;
        const composerTop = (await page.getByRole("textbox", { name: "Message One" }).boundingBox())!.y;
        expect(lastSuggestion.y + lastSuggestion.height).toBeLessThanOrEqual(composerTop + 1);
        await page.screenshot({ path: testInfo.outputPath("chat-welcome-200-percent.png"), animations: "disabled" });
        await page.setViewportSize({ width: 393, height: 844 });
      }
    }
    const composer = page.getByRole("textbox", { name: "Message One" });
    await composer.fill("First question 👋");
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await expect.poll(() => typeof finishFirst).toBe("function");
    await page.getByRole("button", { name: "Open chat history", exact: true }).click();
    await expect(page.getByRole("button", { name: entry, exact: true })).toBeDisabled();
    finishFirst!();
    await page.getByLabel("Agent chat history", { exact: true }).getByRole("button", { name: "Close chat history", exact: true }).click();
    await expect(page.getByRole("button", { name: "Try again", exact: true })).toBeVisible();
    await composer.fill("Unsaved draft مرحبا");
    await page.getByRole("button", { name: "Open chat history", exact: true }).click();
    const create = page.getByRole("button", { name: entry, exact: true });
    await expect(create).toBeEnabled();
    await create.focus();
    await expect(create).toBeFocused();
    const box = await create.boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44);
    await page.context().setOffline(true);
    await create.press("Enter");
    await expect(page.getByRole("button", { name: "Close chat history", exact: true })).toHaveCount(0);
    await expect(composer).toHaveValue("");
    await expect(page.getByText("First question 👋", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Try again", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Open chat history", exact: true })).toBeFocused();
    await page.context().setOffline(false);
    await composer.fill("A new question");
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await expect(page.getByText("Ready for your new question.", { exact: true })).toBeVisible();
    if (width === 393 && !anonymous) {
      // Let the send button finish handing its space back to the attachment control.
      await expect(page.locator("[data-one-editor]")).toHaveAttribute("data-one-editor", "idle");
      await page.locator("[data-one-editor]").evaluate(async node => {
        await Promise.all(node.getAnimations({ subtree: true }).filter(animation =>
          animation.effect?.getComputedTiming().iterations !== Infinity
        ).map(animation => animation.finished.catch(() => {})));
      });
      const formBox = (await page.getByTestId("agent-chat-composer").boundingBox())!;
      const attachTrigger = page.getByTestId("agent-chat-attach-trigger");
      const attachBox = (await attachTrigger.boundingBox())!;
      const voiceBox = (await page.getByRole("button", { name: "Start voice mode", exact: true }).boundingBox())!;
      expect(attachBox.width).toBe(44);
      expect(attachBox.height).toBe(44);
      expect(Math.abs((attachBox.y + attachBox.height / 2) - (voiceBox.y + voiceBox.height / 2))).toBeLessThanOrEqual(1);
      expect(Math.abs((attachBox.x - formBox.x) - ((formBox.x + formBox.width) - (voiceBox.x + voiceBox.width)))).toBeLessThanOrEqual(1);
      await attachTrigger.click();
      await expect(page.getByTestId("attach-source-one-files")).toBeVisible();
      await expect(page.getByTestId("attach-source-google-drive")).toHaveCount(0);
      await page.keyboard.press("Escape");
    }
    expect(turns).toBe(2);
    // An unlocked owner can list their own threads from the drawer. Starting
    // fresh must never request a prior transcript or read another owner.
    if (anonymous) expect(history).toEqual([]);
    else expect([...new Set(history)]).toEqual(["/api/one/agent-chat/conversations/new-chat-test-owner"]);
    expect(errors).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath("new-chat-recovered.png") });
  });
}

test("market gainers open Market stock details without leaving One chat", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 844 });
  // The chart merges today's quote into the series. Anchor the weekly sample to it.
  const quoteTime = new Date().toISOString();
  const selectedReads: string[] = [];
  let marketReads = 0;
  let chatTurns = 0;
  const gainer = {
    symbol: "DEMO",
    company_name: "Sample Company",
    price: 18.25,
    change_pct: 9.5,
    as_of: quoteTime,
  };
  const json = (payload: unknown) => ({
    contentType: "application/json",
    body: JSON.stringify(payload),
  });
  await page.route("http://localhost/**", async route => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname === "/new-chat-fixture") {
      return route.fulfill({ contentType: "text/html; charset=utf-8", body: `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><div id="root"></div><script>${script.replace(/<\/script/gi, "<\\/script")}</script>` });
    }
    if (pathname === "/api/one/personal-agent/status") return route.fulfill(json({ hostingMode: "shared" }));
    if (pathname.startsWith("/api/finance/market/insights/baseline/")) {
      marketReads += 1;
      if (marketReads === 1) return route.fulfill({ status: 503, ...json({}) });
      return route.fulfill(json({ movers: { gainers: [gainer], losers: [], active: [], stale: true } }));
    }
    if (pathname === "/api/market/quotes") {
      return route.fulfill(json({ quotes: [{ ...gainer, quoted_at: quoteTime }] }));
    }
    if (pathname.startsWith("/api/finance/market/history/")) {
      selectedReads.push(`history:${searchParams.get("symbol")}:${searchParams.get("period") ?? "1mo"}`);
      const date = Date.parse(quoteTime) / 1000;
      return route.fulfill(json({ points: [14, 3, 0].map((days, i) => ({ t: date - days * 86400, p: 16 + i })) }));
    }
    if (pathname.startsWith("/api/finance/market/news/")) {
      selectedReads.push("news:" + searchParams.get("symbols"));
      return route.fulfill(json({ items: [{
        symbol: "DEMO", title: "Sample Company reports quarterly results", url: "https://example.test/sample",
        source_name: "Sample News", published_at: quoteTime,
      }] }));
    }
    if (pathname === "/api/one/agent-chat" && route.request().method() === "POST") {
      chatTurns += 1;
      const { threadId } = route.request().postDataJSON();
      const runId = "gainers-run";
      const toolCallId = "gainers-call";
      const events = [
        { type: "RUN_STARTED", threadId, runId },
        { type: "TOOL_CALL_START", toolCallId, toolCallName: "show_market_gainers" },
        { type: "TOOL_CALL_ARGS", toolCallId, delta: "{}" },
        { type: "TOOL_CALL_END", toolCallId },
        { type: "TOOL_CALL_RESULT", toolCallId, messageId: "gainers-result", role: "tool",
          content: JSON.stringify({ status: "card_offered", structured: { type: "one.finance_top_gainers.v1" } }) },
        { type: "TEXT_MESSAGE_START", messageId: "gainers-answer", role: "assistant" },
        { type: "TEXT_MESSAGE_CONTENT", messageId: "gainers-answer", delta: "I opened the Top Gainers card in Chat." },
        { type: "TEXT_MESSAGE_END", messageId: "gainers-answer" },
        { type: "RUN_FINISHED", threadId, runId },
      ];
      return route.fulfill({ contentType: "text/event-stream", body: events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") });
    }
    return route.fulfill(json({}));
  });

  await page.goto("http://localhost/new-chat-fixture?vault=1&typing=1");
  const chatUrl = page.url();
  const composer = page.getByRole("textbox", { name: "Message One" });
  await composer.fill("Show me today's top gainers");
  await page.getByRole("button", { name: "Send message", exact: true }).click();

  const transcript = page.getByRole("region", { name: "Agent conversation history" });
  await expect(transcript.getByRole("heading", { name: "Top Gainers" })).toBeVisible();
  await expect(transcript.getByText("Top Gainers are unavailable right now.", { exact: true })).toBeVisible();
  await transcript.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(transcript.getByText(/Saved prices/)).toBeVisible();
  expect(marketReads).toBe(2);
  expect(chatTurns).toBe(1);
  const row = transcript.getByRole("button", { name: /DEMO/ });
  await expect(row).toContainText("+9.50%");
  // The visible sparkline loads its price series. Opening the sheet should
  // reuse it, adding only the intraday series and the selected company's news.
  await expect.poll(() => selectedReads.slice()).toEqual(["history:DEMO:1mo"]);
  await row.click();
  const detail = page.getByRole("dialog", { name: "Sample Company", exact: true });
  await expect(detail.getByRole("region", { name: "Stock quote" })).toContainText("$18.25");
  await expect(detail.getByRole("region", { name: "Price history" })).toBeVisible();
  await detail.getByRole("button", { name: "1W", exact: true }).click();
  await expect(detail.getByRole("button", { name: "1W", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(detail.getByRole("heading", { name: "Company facts" })).toBeVisible();
  await expect(detail.getByRole("region", { name: "Company news" })).toContainText("Sample Company reports quarterly results");
  expect(selectedReads.sort()).toEqual(["history:DEMO:1d", "history:DEMO:1mo", "news:DEMO"]);
  await expect(page).toHaveURL(chatUrl);

  await page.keyboard.press("Escape");
  await expect(detail).toBeHidden();
  await expect(transcript.getByRole("heading", { name: "Top Gainers" })).toBeVisible();
  await expect(composer).toBeVisible();
  await expect(page).toHaveURL(chatUrl);
});

const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

async function openNativeChat(page: Page, respond: (message: string) => string | Promise<string>, width = 375) {
  await page.setViewportSize({ width, height: 844 });
  const writes: string[] = [];
  const titles: unknown[] = [];
  const turns: string[] = [];
  await page.route("http://localhost/**", async route => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (pathname === "/new-chat-fixture") return route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><div id="root"></div><script>${script.replace(/<\/script/gi, "<\\/script")}</script>`,
    });
    if (pathname === "/fixture-pod/agent-chat/capabilities") return route.fulfill({
      json: { nativeAdkChatVersion: 1, nativeLocationChatReview: true, nativeLocationChatConversation: true },
    });
    if (pathname === "/fixture-pod/agent-chat") {
      const { threadId, message } = request.postDataJSON();
      turns.push(threadId);
      return route.fulfill({
        contentType: "text/event-stream",
        body: frame("start", { sessionId: threadId }) + await respond(message),
      });
    }
    if (request.method() === "PATCH" && pathname === "/api/one/agent-chat/conversations/" + turns[0]) {
      titles.push(request.postDataJSON());
    } else if (request.method() !== "GET") writes.push(pathname);
    return route.fulfill({ json: {} });
  });
  await page.goto("http://localhost/new-chat-fixture?vault=1&typing=1&native=1");
  return { turns, writes, titles };
}

for (const width of [390, 1280]) for (const theme of ["light", "dark"] as const) {
  test(`Chat title follows Pod history and Search at ${width}px ${theme}`, async ({ page }, info) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
    await page.emulateMedia({ colorScheme: theme });
    await page.addInitScript(() => {
      const realFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input, location.href);
        if (url.pathname.startsWith("/api/pkm/domain-snapshot/")) return new Response(null, { status: 404 });
        if (url.pathname === "/api/pkm/store-domain") return Response.json({ success: true, data_version: 1 });
        if (url.pathname !== "/fixture-pod/agent-chat/events") return realFetch(input, init);
        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('event: snapshot\ndata: {"active":[]}\n\n'));
            const publish = (event: Event) => {
              const conversationId = (event as CustomEvent<string>).detail;
              controller.enqueue(encoder.encode(
                `event: conversation_title_changed\ndata: ${JSON.stringify({ conversationId })}\n\n`,
              ));
            };
            window.addEventListener("fixture-title-change", publish, { signal: init?.signal ?? undefined });
            document.documentElement.dataset.fixtureTitleStream = "open";
            init?.signal?.addEventListener("abort", () => {
              document.documentElement.dataset.fixtureTitleStream = "closed";
              controller.close();
            }, { once: true });
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      };
    });
    await page.route("**/*", route => route.abort());
    await openNativeChat(page, () => frame("done", {}), width);
    const id = "day-brief";
    const row = {
      id, title: "New chat", status: "active", is_main_chat: false, message_count: 2,
      updated_at: new Date().toISOString(),
    };
    let searchReads = 0;
    await page.route("**/api/one/agent-chat/**", route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (request.method() === "PATCH" && path.endsWith("/conversations/" + id)) {
        row.title = request.postDataJSON().title;
        return route.fulfill({ json: row });
      }
      if (path.includes("/conversations/")) return route.fulfill({ json: { conversations: [row] } });
      if (path.endsWith("/history/" + id)) return route.fulfill({ json: {
        conversation_id: id, messages: [
          { id: "greeting", role: "user", content: "Hello, How can you help me today?" },
          { id: "priorities", role: "assistant", content: "Here are your priorities for today." },
        ].map(message => ({ ...message, conversation_id: id, status: "complete" })),
      } });
      if (path.endsWith("/search")) {
        searchReads++;
        const query = String(request.postDataJSON().query).toLowerCase();
        return route.fulfill({ json: {
          results: row.title.toLowerCase().includes(query)
            ? [{ conversation: row, messageId: null, excerpt: "" }] : [],
          incomplete: false, nextCursor: null,
        } });
      }
      return route.fallback();
    });
    await page.reload();
    await page.evaluate(dark => document.documentElement.classList.toggle("dark", dark), theme === "dark");
    await expect(page.locator("html")).toHaveAttribute("data-fixture-title-stream", "open");
    const history = page.getByRole("button", { name: "Open chat history", exact: true });
    const label = page.locator("[data-agent-history-row-title]").filter({ hasNotText: "Get the app" });
    await history.click();
    await expect(label).toHaveText("New chat");
    await page.getByRole("button", { name: /^New chat/ }).click();
    await expect(page.getByText("Here are your priorities for today.")).toBeVisible();
    const header = page.getByTestId("agent-chat-header-status");
    const publish = (title: string) => {
      row.title = title;
      return page.evaluate(detail => window.dispatchEvent(new CustomEvent("fixture-title-change", { detail })), id);
    };
    await history.click();
    await publish("Today's Priorities Brief");
    await expect(label).toHaveText("Today's Priorities Brief");
    const search = page.getByRole("searchbox", { name: "Search chats" });
    await search.fill("Day Brief Preferences");
    await expect.poll(() => searchReads).toBeGreaterThan(0);
    await publish("Day Brief Preferences");
    await expect(page.getByLabel("Chat search results").getByText("Day Brief Preferences")).toBeVisible();
    await expect(search).toHaveValue("Day Brief Preferences");
    await search.fill("");
    await expect(label).toHaveText("Day Brief Preferences");
    await expect(header).toHaveText("Day Brief Preferences");
    await page.getByRole("button", { name: "Open actions for Day Brief Preferences" }).click();
    await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
    const customTitle = "My daily planning and priority notes for the whole week";
    await page.getByRole("textbox", { name: "Rename chat" }).fill(customTitle);
    await page.getByRole("button", { name: "Save chat name" }).click();
    await expect(label).toHaveText(/…$/);
    await expect(page.getByRole("button", { name: /^My daily planning/ })).toHaveAttribute("title", customTitle);
    await publish(row.title);
    await expect(label).toContainText("My daily planning and priority notes");
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    const box = (await label.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
    await page.screenshot({ path: info.outputPath("chat-titles.png"), animations: "disabled" });
    await page.getByRole("button", { name: "Close chat history", exact: true }).click();
    await expect(header).toContainText("My daily planning and priority notes");
    await history.click();
    await expect(label).toContainText("My daily planning and priority notes");
    await page.evaluate(() => window.dispatchEvent(new Event("fixture-sign-out")));
    await expect(header).not.toContainText("My daily planning and priority notes");
    await expect(page.getByText(/^My daily planning and priority notes/)).toHaveCount(0);
    await expect(page.locator("html")).toHaveAttribute("data-fixture-title-stream", "closed");
    await page.reload();
    await history.click();
    await expect(label).toContainText("My daily planning and priority notes");
    expect(errors).toEqual([]);
  });
}

for (const width of [320, 390, 1280]) for (const theme of ["light", "dark"] as const) {
  test(`One keeps the microphone on the left while composing at ${width}px ${theme}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ colorScheme: theme });
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin !== "http://localhost") return route.abort();
      if (url.pathname === "/new-chat-fixture") return route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<!doctype html><html class="${theme}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><div id="root"></div><script>${script.replace(/<\/script/gi, "<\\/script")}</script></html>`,
      });
      if (url.pathname.includes("/conversations/")) return route.fulfill({ json: { conversations: [
        { id: "pinned-main", title: "One", status: "active", is_main_chat: true,
          message_count: 1, updated_at: new Date().toISOString() },
      ] } });
      if (url.pathname.endsWith("/history/pinned-main")) return route.fulfill({ json: {
        conversation_id: "pinned-main", messages: [
          { id: "earlier", role: "assistant", status: "complete", conversation_id: "pinned-main", content: "What would you like to work on next?" },
        ],
      } });
      return route.fulfill({ json: {} });
    });
    await page.goto("http://localhost/new-chat-fixture?vault=1&typing=1&feedback=1&switch=1&bar=1");
    await expect(page.getByText("What would you like to work on next?", { exact: true })).toBeVisible();
    const field = page.getByPlaceholder("Ask One anything...", { exact: true });
    const card = page.locator("[data-one-editor]");
    const mic = card.locator('[data-agent-composer-action="mic"]');
    const send = card.locator('[data-agent-composer-action="send"]');
    const add = card.getByTestId("agent-chat-attach-trigger");
    const notice = page.getByTestId("model-switch-notice");
    const picker = page.getByTestId("agent-chat-model-picker");
    const settle = async () => {
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      // One resize can replace another, so wait until none is left.
      await card.evaluate(async node => {
        const frame = node.parentElement?.closest('[data-agent-dock-surface="text"]') ?? node;
        for (let running = frame.getAnimations(); running.length; running = frame.getAnimations())
          await Promise.all(running.map(animation => animation.finished.catch(() => {})));
      });
    };
    await expect(field).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    await settle();
    await expect(notice).toHaveCount(0);
    await expect(mic).toBeVisible();
    await expect(send).toBeHidden();
    const idle = (await card.boundingBox())!;
    expect(idle.height).toBeLessThan(65);
    const seat = (await mic.boundingBox())!;
    const box = (await field.boundingBox())!;
    const addBox = (await add.boundingBox())!;
    expect(seat.x).toBeLessThan(addBox.x);
    expect(seat.x + seat.width).toBeLessThanOrEqual(box.x);
    expect(box.x + box.width).toBeLessThanOrEqual(addBox.x);
    await page.screenshot({ path: info.outputPath("idle.png"), animations: "disabled" });
    // The bar on the other screens holds the microphone in the same seat.
    const route = () => page.evaluate(() => window.dispatchEvent(new Event("fixture-route")));
    const orb = page.getByTestId("one-voice-agent-bar-start-icon").locator("> span").first();
    await route();
    await expect(orb).toBeVisible();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const bar = (await orb.boundingBox())!;
    await page.screenshot({ path: info.outputPath("dashboard.png"), animations: "disabled" });
    expect(Math.abs(bar.x - seat.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(bar.y - seat.y)).toBeLessThanOrEqual(2);
    expect([bar.width, bar.height]).toEqual([seat.width, seat.height]);
    const barColour = await orb.locator("> span").evaluate(node => getComputedStyle(node).backgroundColor);
    await route();
    await expect(field).toBeVisible();
    await settle();
    expect(await mic.boundingBox()).toEqual(seat);
    const micColour = () => mic.evaluate(node => getComputedStyle(node, "::before").backgroundColor);
    expect(await micColour()).toBe(barColour);
    // One text box for every size: the same node must survive each change.
    await field.evaluate(node => { (node as HTMLElement).dataset.kept = "yes"; });
    await field.focus();
    await settle();
    {
      // Focus alone moves nothing. One line of text stays beside the actions.
      expect(await card.boundingBox()).toEqual(idle);
      await expect(send).toBeHidden();
      await field.fill("Plan my day");
      await settle();
      await expect(send).toBeEnabled();
      await expect(card).toHaveAttribute("data-one-editor", "draft");
      expect(await mic.boundingBox()).toEqual(seat);
      expect((await add.boundingBox())!.x).toBeLessThan((await send.boundingBox())!.x);
      // Send has the accent now, so the microphone gives it up.
      expect(await micColour()).not.toBe(barColour);
      expect((await card.boundingBox())!.height).toBeCloseTo(idle.height, 0);
      await page.screenshot({ path: info.outputPath("one-line.png"), animations: "disabled" });
      // A long line opens the second row while the caret stays mid-text.
      await field.evaluate((node: HTMLTextAreaElement) => node.setSelectionRange(4, 4));
      // Watch every frame: growing must not move or squash the microphone.
      await mic.evaluate(node => {
        const seen: number[][] = [];
        (window as unknown as { micFrames: number[][] }).micFrames = seen;
        const watch = () => {
          const { x, y, height } = node.getBoundingClientRect();
          seen.push([x, y, height]);
          if (seen.length < 240) requestAnimationFrame(watch);
        };
        watch();
      });
      await page.keyboard.type("the rest of ");
      const long = "a very long and busy ".repeat(width < 640 ? 1 : 6);
      await page.keyboard.type(long);
      await settle();
      await expect(card).toHaveAttribute("data-one-editor", "expanded");
      await expect(field).toBeFocused();
      const frames = await page.evaluate(() => (window as unknown as { micFrames: number[][] }).micFrames);
      expect(frames.length).toBeGreaterThan(5);
      const drift = Math.max(...frames.map(([x, y, height]) =>
        Math.max(Math.abs(x - seat.x), Math.abs(y - seat.y), Math.abs(height - seat.height))));
      await info.attach("mic-drift", { body: String(drift) });
      expect(drift).toBeLessThanOrEqual(2);
      await expect(field).toHaveValue(`Planthe rest of ${long} my day`);
      expect(await field.evaluate((node: HTMLTextAreaElement) => node.selectionStart)).toBe(16 + long.length);
      // Shorter text stays open. Only an empty box closes it.
      await field.fill("Hi");
      await settle();
      await expect(card).toHaveAttribute("data-one-editor", "expanded");
      expect((await mic.boundingBox())!.x).toBe(seat.x);
      await page.screenshot({ path: info.outputPath("latched.png"), animations: "disabled" });
      await field.fill("");
      await settle();
      expect(await mic.boundingBox()).toEqual(seat);
      await expect(send).toBeHidden();
      expect((await card.boundingBox())!.height).toBeCloseTo(idle.height, 0);
      await field.fill("a\n");
      await settle();
      await expect(card).toHaveAttribute("data-one-editor", "expanded");
      await field.fill("Hi");
      await settle();
    }
    await expect(send).toBeVisible();
    const blank = (await field.boundingBox())!;
    expect(blank.width).toBeGreaterThan(idle.width - 32);
    expect(blank.height).toBeGreaterThanOrEqual(44);
    const rail = async () => Promise.all([mic, add, send].map(async control => (await control.boundingBox())!));
    const positions = await rail();
    expect(positions[0].x).toBe(seat.x);
    expect(positions[0].y).toBeCloseTo(positions[2].y, 0);
    expect(positions[1].x).toBeGreaterThan(idle.x + idle.width / 2);
    expect(idle.x + idle.width - (positions[2].x + positions[2].width)).toBeLessThanOrEqual(8);
    expect(positions[1].x).toBeGreaterThan(positions[0].x);
    expect(positions[2].y).toBeGreaterThanOrEqual(blank.y + blank.height - 1);
    await page.screenshot({ path: info.outputPath("focused.png"), animations: "disabled" });
    await field.fill("Organize my notes.\nStart with today’s priorities.");
    await expect(send).toBeEnabled();
    await settle();
    expect((await field.boundingBox())!.height).toBeGreaterThan(blank.height);
    for (const [index, rect] of (await rail()).entries()) {
      expect(rect.x).toBeCloseTo(positions[index].x, 0);
      expect(rect.y).toBeCloseTo(positions[index].y, 0);
    }
    await page.screenshot({ path: info.outputPath("multiline.png"), animations: "disabled" });
    await expect(field).toHaveAttribute("data-kept", "yes");
    await field.blur();
    await expect(send).toBeVisible();
    await page.getByRole("button", { name: "Open One profile" }).click();
    await picker.click();
    const hydrogen = page.getByRole("option", { name: /Gemini 4 Hydrogen/ });
    await expect(hydrogen).toBeEnabled();
    await page.screenshot({ path: info.outputPath("hydrogen.png"), animations: "disabled" });
    await hydrogen.click();
    await expect(picker).toHaveAccessibleName("Model and runtime, Gemini 4 Hydrogen");
    await page.getByRole("button", { name: "Close One profile" }).click();
    await expect(notice).toHaveAttribute("title", "Switched to Gemini 4 Hydrogen · Same chat. The new model may reread earlier messages.");
    await expect(notice.getByText(width < 640
      ? "Gemini 4 Hydrogen · May reread this chat"
      : "Switched to Gemini 4 Hydrogen · Same chat. The new model may reread earlier messages.", { exact: true })).toBeVisible();
    expect(await notice.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect((await notice.boundingBox())!.y).toBeGreaterThan(420);
    await expect(notice).toHaveCSS("font-size", "12px");
    await expect(field).toHaveValue("Organize my notes.\nStart with today’s priorities.");
    await page.screenshot({ path: info.outputPath("switched.png"), animations: "disabled" });
    // Keys can queue behind a busy frame and arrive together. None may be lost.
    await field.fill("");
    await field.focus();
    const burst = "please find the notes from my last meeting and tell me what I promised ".repeat(3);
    await page.keyboard.type(burst);
    await expect(field).toHaveValue(burst);
    expect(errors).toEqual([]);
    await field.fill("line\n".repeat(20));
    await settle();
    expect((await field.boundingBox())!.height).toBeLessThanOrEqual(220);
    expect(await field.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
    await field.fill("");
    await field.blur();
    await settle();
    expect((await card.boundingBox())!.height).toBeCloseTo(idle.height, 0);
    expect(errors).toEqual([]);
  });

  test(`signed-in chat suggestion and mic feedback at ${width}px ${theme}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ colorScheme: theme });
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
    let turns = 0;
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin !== "http://localhost") return route.abort();
      if (url.pathname === "/new-chat-fixture") return route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<!doctype html><html class="${theme}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><div id="root"></div><script>${script.replace(/<\/script/gi, "<\\/script")}</script></html>`,
      });
      if (url.pathname === "/api/one/agent-chat" && route.request().method() === "POST") {
        turns++;
        const events = [
          { type: "RUN_STARTED", threadId: route.request().postDataJSON().threadId, runId: "fixture" },
          { type: "RUN_ERROR", code: "ENDPOINT_UNAVAILABLE:POD_DIRECT_NOT_READY", message: "Connection failed." },
        ];
        return route.fulfill({ contentType: "text/event-stream", body: events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") });
      }
      return route.fulfill({ json: {} });
    });
    await page.goto("http://localhost/new-chat-fixture?vault=1&typing=1&feedback=1");
    const mic = page.getByTestId("one-voice-agent-chat-start");
    const status = page.getByTestId("agent-chat-voice-unavailable-inline");
    const starters = page.getByTestId("agent-chat-suggestions").getByRole("button");
    await expect(starters.first()).toBeEnabled();
    await page.evaluate(() => document.fonts.ready);
    // Quiet until asked: the notice appears on a tap and leaves by itself.
    await expect(status).toHaveCount(0);
    await mic.click();
    await expect(status).toContainText("You can type instead.");
    await expect(status).toBeInViewport({ ratio: 1 });
    const [notice, input, last] = await Promise.all([
      status.boundingBox(), page.getByTestId("agent-chat-composer").boundingBox(), starters.last().boundingBox(),
    ]);
    expect(notice!.y + notice!.height).toBeLessThanOrEqual(input!.y);
    expect(last!.y + last!.height).toBeLessThanOrEqual(notice!.y);
    expect(await status.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await expect(page.locator("select")).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("starter.png"), animations: "disabled" });
    await expect(status).toHaveCount(0, { timeout: 8_000 });
    await starters.first().click();
    await expect(page.getByText(/Open Hosting in Profile/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Open Hosting", exact: true })).toBeEnabled();
    expect(turns).toBe(1);
    expect(errors).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath("recovery.png"), animations: "disabled" });
  });
}

test("One shows its wake lines while it checks and starts the agent", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 375, height: 844 });
  await page.route("http://localhost/**", route =>
    new URL(route.request().url()).pathname === "/new-chat-fixture"
      ? route.fulfill({
          contentType: "text/html; charset=utf-8",
          body: `<!doctype html><meta charset="utf-8"><style>${css}</style><div id="root"></div><script>${script.replace(/<\/script/gi, "<\\/script")}</script>`,
        })
      : route.fulfill({ json: {} }));
  await page.goto("http://localhost/new-chat-fixture?vault=1&typing=1&wake=1");
  const subtitle = page.getByTestId("agent-chat-header-status");
  // The line rotates, so any one of them is right at any moment.
  const wakeLine = new RegExp(`^(?:${[WAKE_LINE_FIRST, ...AGENT_WAKE_MESSAGES.slice(1)]
    .map(line => line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})$`);
  await expect(subtitle).toHaveText(wakeLine);
  await page.evaluate(() => window.dispatchEvent(new Event("fixture-waking")));
  await expect(subtitle).toHaveText(wakeLine);
  await expect(subtitle.locator(":scope > span")).toHaveCSS("opacity", "1");
  await expect(page.getByRole("textbox", { name: "Message One" })).toBeEditable();
  await page.screenshot({ path: testInfo.outputPath("starting-agent.png") });
  expect(await page.evaluate(() => performance.getEntriesByName("hushh:wake:mount:verdict").length)).toBe(1);
});

test("native settled prose stops blinking before the run receipt", async ({ page }, testInfo) => {
  await page.addInitScript(() => {
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      if (String(input) !== "/fixture-pod/agent-chat") return original(input, init);
      const { threadId } = JSON.parse(String(init?.body));
      const encoder = new TextEncoder();
      return new Response(new ReadableStream({
        start(controller) {
          const emit = (event: string, data: unknown) =>
            controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
          emit("start", { sessionId: threadId });
          emit("message", { author: "one", partial: true, content: { parts: [{ text: "Mercury" }] } });
          window.addEventListener("fixture-settle", () => {
            emit("message", { author: "one", partial: false, id: "answer", content: { parts: [{ text: "Mercury is closest." }] } });
          }, { once: true });
          window.addEventListener("fixture-done", () => {
            emit("done", {});
            controller.close();
          }, { once: true });
        },
      }), { headers: { "content-type": "text/event-stream" } });
    };
  });
  await openNativeChat(page, () => { throw new Error("Unexpected second transport"); });
  await page.getByRole("textbox", { name: "Message One" }).fill("Which planet is closest?");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  const row = page.locator('[data-message-role="assistant"]').last();
  const cursor = row.locator("[data-agent-streaming-cursor]");
  await expect(cursor).toHaveCount(1);
  await page.evaluate(() => window.dispatchEvent(new Event("fixture-settle")));
  await expect(row).toContainText("Mercury is closest.");
  await expect(cursor).toHaveCount(0);
  await expect(row).toHaveAttribute("data-message-status", "streaming");
  await expect(page.getByTestId("agent-chat-header-status")).toHaveText("Finishing…");
  await page.screenshot({ path: testInfo.outputPath("native-text-settled.png") });
  await page.evaluate(() => window.dispatchEvent(new Event("fixture-done")));
  await expect(row).toHaveAttribute("data-message-status", "done");
});

test("native chat keeps both answers in order when the next question is already queued", async ({ page }, testInfo) => {
  await page.addInitScript(() => {
    localStorage.setItem("CapacitorStorage.hushh_settings", JSON.stringify({ queueWhileReplying: true }));
  });
  const first = "Which planet is closest to the Sun?";
  const second = "Which is the largest planet?";
  const replies = ["Mercury is the closest planet to the Sun.", "Jupiter is the largest planet."];
  const requests: string[] = [];
  let release!: () => void;
  const firstResponse = new Promise<void>(resolve => { release = resolve; });
  const { turns } = await openNativeChat(page, async message => {
    const index = requests.push(message) - 1;
    if (index === 0) await firstResponse;
    return frame("message", { author: "one", content: { parts: [{ text: replies[index] }] } }) + frame("done", {});
  });
  const composer = page.getByRole("textbox", { name: "Message One" });
  const send = async (text: string) => {
    await composer.fill(text);
    await page.getByRole("button", { name: "Send message", exact: true }).click();
  };
  await send(first);
  try {
    await expect.poll(() => requests).toEqual([first]);
    await send(second);
    await expect(composer).toHaveValue("");
    expect(requests).toEqual([first]);
  } finally {
    release();
  }
  const transcript = page.getByRole("region", { name: "Agent conversation history" });
  for (const reply of replies) await expect(transcript.getByText(reply, { exact: true })).toHaveCount(1);
  const text = await transcript.innerText();
  const positions = [first, replies[0]!, second, replies[1]!].map(item => text.indexOf(item));
  expect(positions.every((position, i) => position >= 0 && (!i || position > positions[i - 1]!))).toBe(true);
  expect(requests).toEqual([first, second]);
  expect(turns).toEqual([turns[0], turns[0]]);
  await page.screenshot({ path: testInfo.outputPath("ordered.png") });
});

for (const { width, dark } of [{ width: 390, dark: false }, { width: 1280, dark: true }])
  test(`private chat reads this device's receipts mid-answer at ${width}px`, async ({ page }, testInfo) => {
    await page.emulateMedia({ colorScheme: dark ? "dark" : "light" });
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    const request = { from_date: "2026-12-01", to_date: "2027-01-01", timezone: "UTC", limit: 10 };
    const requestId = "a".repeat(48);
    // Playwright fulfils a whole body at once; this reply has to stay open until the device answers.
    await page.addInitScript(({ requestId, request }) => {
      const send = window.fetch.bind(window);
      const encode = (event: string, data: unknown) =>
        new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      const seen = { turn: null as unknown, reads: [] as unknown[], release: () => {} };
      (window as unknown as { __receipts: typeof seen }).__receipts = seen;
      let stream: ReadableStreamDefaultController<Uint8Array>;
      window.fetch = async (input, init) => {
        const path = new URL(String(input instanceof Request ? input.url : input), location.href).pathname;
        if (path === "/fixture-pod/agent-chat/capabilities")
          return Response.json({ nativeAdkChatVersion: 1, nativeReceiptReadVersion: 1 });
        if (path === "/fixture-pod/agent-chat") {
          const turn = JSON.parse(String(init?.body));
          seen.turn = turn;
          return new Response(new ReadableStream<Uint8Array>({ start(controller) {
            stream = controller;
            stream.enqueue(encode("start", { sessionId: turn.threadId }));
            stream.enqueue(encode("receipt_context", { requestId, tool: "list_recent_receipts", request }));
          } }), { headers: { "Content-Type": "text/event-stream" } });
        }
        if (path === "/fixture-pod/agent-chat/receipt-context") {
          seen.reads.push(JSON.parse(String(init?.body)));
          seen.release = () => {
            stream.enqueue(encode("message", { author: "one", content: { parts: [{ text: "Your receipts have not synced here yet." }] } }));
            stream.enqueue(encode("done", {}));
            stream.close();
          };
          return new Response(null, { status: 204 });
        }
        return send(input, init);
      };
    }, { requestId, request });
    await openNativeChat(page, () => "", width);
    await page.evaluate(on => document.documentElement.classList.toggle("dark", on), dark);
    const question = "Show my recent bills";
    await page.getByRole("textbox", { name: "Message One" }).fill(question);
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    const transcript = page.getByRole("region", { name: "Agent conversation history" });
    await expect(transcript.getByText(question, { exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("first.png") });

    const seen = () => page.evaluate(() => {
      const { turn, reads } = (window as unknown as { __receipts: { turn: Record<string, unknown>; reads: Array<Record<string, unknown>> } }).__receipts;
      return { turn, reads };
    });
    await expect.poll(async () => (await seen()).reads.length).toBe(1);
    const { turn, reads: [read] } = await seen();
    expect(turn.receiptContext).toBe(true);
    // This device has nothing saved, so it says so in the closed shape the agent accepts.
    expect(read).toMatchObject({ requestId, threadId: turn.threadId, runId: turn.runId,
      result: { status: "unavailable", code: "receipts_not_synced", operation: "list_recent_receipts" } });
    await page.screenshot({ path: testInfo.outputPath("reading.png") });
    await page.evaluate(() => (window as unknown as { __receipts: { release: () => void } }).__receipts.release());
    await expect(transcript.getByText("Your receipts have not synced here yet.", { exact: true })).toHaveCount(1);
    await expect(page.getByRole("button", { name: /stop/i })).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("settled.png"), animations: "disabled" });
    expect((await seen()).reads).toHaveLength(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  });

for (const scenario of ["cancel", "confirm", "expired", "unverified", "multiple", "failed"] as const) {
  test(`native action review at turn completion, ${scenario}`, async ({ page }, testInfo) => {
    const content = "Use short paragraphs.\nKeep dates explicit.";
    const { turns, titles, writes } = await openNativeChat(page, () => {
      const proposal = frame("client_directive", {
        kind: "action", id: "core_file_edit", payload: {
          actionId: "core_files.apply_edit", fileName: scenario === "unverified" ? "unknown.md" : "style.md",
          contentOrPatch: content, summary: "Use shorter paragraphs", proposalId: "corefile_test",
        },
      });
      const theme = frame("client_directive", {
        kind: "confirm_action", id: "switch_theme", payload: { actionId: "preferences.set_theme", theme: "dark" },
      });
      const directives = scenario === "confirm" || scenario === "expired" ? theme : proposal + (scenario === "multiple" ? theme : proposal);
      const terminal = scenario === "failed" ? frame("error", { code: "AGENT_ERROR" }) : frame("done", {});
      return directives + terminal;
    });
    await page.getByRole("textbox", { name: "Message One" }).fill("Suggest a more concise writing style.");
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await expect.poll(() => turns.length).toBe(1);
    const card = page.getByTestId("specialist-directive-card");
    if (scenario === "cancel") {
      await expect(card).toHaveCount(1);
      await expect(page.getByText("I prepared a change for your review.")).toBeVisible();
      await expect(page.getByText(/generate a response/)).toHaveCount(0);
      await expect(card).toContainText("style.md");
      await expect(card).toContainText(content);
      await page.screenshot({ path: testInfo.outputPath("review.png") });
      await card.getByRole("button", { name: "Cancel" }).click();
    } else if (scenario === "confirm") {
      await expect(card).toContainText("Switch to the dark theme?");
      await expect(page.getByText("Switched theme to dark.")).toHaveCount(0);
      await card.getByTestId("specialist-directive-confirm").click();
      await expect(page.getByText("Switched theme to dark.")).toHaveCount(1);
    } else if (scenario === "expired") {
      await expect(card).toContainText("Switch to the dark theme?");
      await page.evaluate(() => window.dispatchEvent(new Event("fixture-sign-out")));
      await card.getByTestId("specialist-directive-confirm").click();
      await expect(page.getByText(/could not complete the confirmed action/)).toBeVisible();
      await expect(page.getByText("Switched theme to dark.")).toHaveCount(0);
    } else if (scenario === "failed") {
      await expect(page.getByText(/complete that response/)).toBeVisible();
    } else {
      await expect(page.getByText(scenario === "multiple" ? /review one action/ : /verify the details/)).toBeVisible();
    }
    await expect(card).toHaveCount(0);
    expect(turns).toHaveLength(1);
    expect(writes).toEqual([]);
    for (const title of titles) expect(title).toEqual({ title: "One" });
  });
}

for (const failFirstRead of [false, true]) test(`signed-in typing survives delayed initial Main history${failFirstRead ? " after a failed read" : ""}`, async ({ page }) => {
  let reads = 0;
  await page.route("**/*", route => route.abort());
  const { turns } = await openNativeChat(page, () => frame("done", {}), 390);
  const main = {
    id: "pinned-main", title: "One", status: "active", is_main_chat: true,
    message_count: 1, updated_at: new Date().toISOString(),
  };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let waiting = false;
  await page.route("**/api/one/agent-chat/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.includes("/conversations/")) {
      waiting = true;
      await gate;
      return route.fulfill({ json: { conversations: [main] } });
    }
    if (!path.endsWith("/history/" + main.id)) return route.fallback();
    // Single-message status probes are independent of the transcript restore.
    if (new URL(route.request().url()).searchParams.get("limit") !== "1") {
      reads++;
      if (failFirstRead && reads === 1) return route.fulfill({ status: 500, json: { detail: "Unavailable" } });
    }
    return route.fulfill({ json: { conversation_id: main.id, messages: [
      { id: "main-answer", role: "assistant", conversation_id: main.id, status: "complete", content: "Earlier Main reply" },
    ] } });
  });
  const composer = page.getByRole("textbox", { name: "Message One" });
  const draft = "Still composing while history opens";
  try {
    await page.reload();
    await expect.poll(() => waiting).toBe(true);
    await composer.fill(draft);
  } finally {
    release();
  }
  await expect(page.getByText("Earlier Main reply", { exact: true })).toBeVisible();
  await expect(composer).toHaveValue(draft);
  expect(reads).toBe(failFirstRead ? 2 : 1);
  expect(turns).toEqual([]);
});

test("signed-in history restores only the selected chat's unsent draft after New and failed switches", async ({ page }) => {
  await page.route("**/*", route => route.abort());
  const { turns } = await openNativeChat(page, () => frame("done", {}), 390);
  const chats = ["Travel plans", "Reading list", "Unavailable chat"].map((title, index) => ({
    id: "saved-" + index, title, status: "active", is_main_chat: false,
    message_count: 1, updated_at: new Date().toISOString(),
  }));
  const draft = "Private draft مرحبا";
  const exposed: string[] = [];
  page.on("request", request => {
    if (request.url().includes(encodeURIComponent(draft)) || request.postData()?.includes(draft)) {
      exposed.push(request.method());
    }
  });
  await page.route("**/api/one/agent-chat/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path.includes("/conversations/")) return route.fulfill({ json: { conversations: chats } });
    const chat = chats.find(row => path.endsWith("/history/" + row.id));
    if (!chat) return route.fallback();
    const id = chat === chats[2] ? "wrong-chat" : chat.id;
    return route.fulfill({ json: { conversation_id: id, messages: [
      { id: "answer-" + id, role: "assistant", conversation_id: id, status: "complete", content: "Answer for " + chat.title },
    ] } });
  });
  await page.reload();
  const composer = page.getByRole("textbox", { name: "Message One" });
  const history = page.getByRole("button", { name: "Open chat history", exact: true });
  const select = async (title: string) => {
    await history.click();
    await page.getByRole("button", { name: new RegExp("^" + title) }).click();
  };
  await select("Travel plans");
  await expect(page.getByText("Answer for Travel plans", { exact: true })).toBeVisible();
  await composer.fill(draft);
  await history.click();
  await page.getByRole("button", { name: "Create new chat", exact: true }).click();
  await expect(composer).toHaveValue("");
  await select("Travel plans");
  await expect(composer).toHaveValue(draft);
  await select("Unavailable chat");
  await expect(page.getByText("Could not load Agent chat.")).toBeVisible();
  await expect(composer).toHaveValue(draft);
  await select("Reading list");
  await expect(page.getByText("Answer for Reading list", { exact: true })).toBeVisible();
  await expect(composer).toHaveValue("");
  await composer.fill("Only for reading");
  await select("Travel plans");
  await expect(composer).toHaveValue(draft);
  expect(exposed).toEqual([]);
  expect(turns).toEqual([]);
  expect(await page.evaluate(value => [localStorage, sessionStorage].some(store =>
    Object.values(store).some(text => String(text).includes(value))), draft)).toBe(false);
});

for (const width of [390, 1280]) for (const theme of ["light", "dark"] as const) {
  test(`a tapped chat shows its placeholder on the next frame at ${width}px ${theme}`, async ({ page }, testInfo) => {
    const errors: string[] = [];
    // WebKit reports each request this fixture blocks as a page error.
    page.on("pageerror", error => { if (!error.message.includes("access control checks")) errors.push(error.message); });
    await page.emulateMedia({ colorScheme: theme });
    await page.route("**/*", route => route.abort());
    await openNativeChat(page, () => frame("done", {}), width);
    const chats = ["Travel plans", "Reading list"].map((title, index) => ({
      id: "saved-" + index, title, status: "active", is_main_chat: false,
      message_count: 60, updated_at: new Date().toISOString(),
    }));
    let release = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/one/agent-chat/**", async route => {
      const path = new URL(route.request().url()).pathname;
      if (path.includes("/conversations/")) return route.fulfill({ json: { conversations: chats } });
      const chat = chats.find(row => path.endsWith("/history/" + row.id));
      if (!chat) return route.fallback();
      if (chat === chats[1]) await gate;
      return route.fulfill({ json: { conversation_id: chat.id, messages: Array.from({ length: 60 }, (_, index) => ({
        id: `${chat.id}-${index}`, role: index % 2 ? "assistant" : "user", conversation_id: chat.id, status: "complete",
        content: `${chat.title} message ${index}`,
      })) } });
    });
    await page.reload();
    await page.evaluate(dark => document.documentElement.classList.toggle("dark", dark), theme === "dark");
    const history = page.getByRole("button", { name: "Open chat history", exact: true });
    await history.click();
    await page.getByRole("button", { name: /^Travel plans/ }).click();
    await expect(page.getByText("Travel plans message 59", { exact: true })).toBeVisible();
    await history.click();
    const target = page.getByRole("button", { name: /^Reading list/ });
    await expect(target).toBeVisible();
    // What the first frame after the tap holds, read inside the page.
    const first = await target.evaluate(element => new Promise<Record<string, unknown>>(resolve => {
      const from = performance.now();
      (element as HTMLElement).click();
      requestAnimationFrame(() => {
        const cover = document.querySelector('[data-testid="agent-chat-opening"]');
        const old = document.querySelector("[aria-label='Agent conversation history']");
        resolve({
          label: cover?.getAttribute("aria-label"),
          old: old && getComputedStyle(old).visibility,
          shown: old ? [...old.querySelectorAll("*")].filter(node => getComputedStyle(node).visibility === "visible").length : -1,
          ms: performance.now() - from,
        });
      });
    }));
    expect(first).toMatchObject({ label: "Opening Reading list", old: "hidden", shown: 0 });
    testInfo.annotations.push({ type: "first frame ms", description: String(first.ms) });
    const cover = page.getByTestId("agent-chat-opening");
    const lines = cover.locator('[data-slot="skeleton"]');
    await expect(lines).toHaveCount(8);
    // Readable against the canvas in both themes, not the same tone as it.
    const contrast = await lines.first().evaluate(element => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const context = canvas.getContext("2d", { willReadFrequently: true })!;
      const layers: string[] = [];
      for (let node: Element | null = element; node; node = node.parentElement) layers.unshift(getComputedStyle(node).backgroundColor);
      const tones = ["#fff", ...layers].map(color => {
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
        return context.getImageData(0, 0, 1, 1).data[0]!;
      });
      return Math.abs(tones.at(-1)! - tones.at(-2)!);
    });
    expect(contrast).toBeGreaterThanOrEqual(12);
    const composer = page.getByRole("textbox", { name: "Message One" });
    const box = async (locator: typeof cover) => (await locator.boundingBox())!;
    await expect.poll(async () => (await box(lines.last())).y + (await box(lines.last())).height).toBeLessThan((await box(composer)).y);
    const column = await box(lines.nth(1));
    await expect(page.getByRole("button", { name: "Close chat history" })).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("opening.png"), animations: "disabled" });
    release();
    const last = page.getByText("Reading list message 59", { exact: true });
    await expect(last).toBeInViewport();
    await expect(cover).toHaveCount(0);
    // The messages take the placeholder's place: same left edge.
    expect(Math.abs((await box(last)).x - column.x)).toBeLessThanOrEqual(16);
    await page.screenshot({ path: testInfo.outputPath("opened.png"), animations: "disabled" });
    expect(errors).toEqual([]);
  });
}

for (const scenario of ["open", "wrong-thread", "draft", "preserve-input", "rename"] as const) {
  test(`native history review: ${scenario}`, async ({ page }) => {
    const target = "trip-2026";
    const title = "Trip budget";
    const payload = scenario === "draft"
      ? { actionId: "chat.start_new", type: "chat.new", title }
      : scenario === "rename" ? { actionId: "chat.rename_conversation", type: "chat.renamed", conversationId: target, title }
      : { actionId: "chat.switch_conversation", type: "chat.switch", conversationId: target, title };
    const answer = (text: string) => frame("message", { author: "one", content: { parts: [{ text }] } });
    let proposed = false;
    const { turns, writes } = await openNativeChat(page, () => {
      if (proposed) return answer("Follow-up") + frame("done", {});
      proposed = true;
      return answer("Ready to review") + frame("client_directive", { id: "chat-action", kind: "action", payload }) + frame("done", {});
    });
    const reads: string[] = [];
    const patches: { id: string; title: string }[] = [];
    let verified = false;
    await page.route("**/api/one/agent-chat/**", async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path.endsWith("/history/" + target)) {
        reads.push(new URL(request.url()).search);
        const id = scenario === "wrong-thread" ? "foreign" : target;
        return route.fulfill({ json: { conversation_id: id, messages: [
          { id: "prior", conversation_id: id, role: "user", status: "complete", content: "Saved thread" },
        ] } });
      }
      const id = path.split("/").at(-1)!;
      if (scenario === "preserve-input" && request.method() === "GET" && path.endsWith("/history/" + turns[0]))
        return route.fulfill({ json: { conversation_id: id, messages: [
          { id: "first", conversation_id: id, role: "assistant", status: "complete", content: "Ready to review" },
        ] } });
      if (request.method() === "PATCH") {
        patches.push({ id, title: request.postDataJSON().title });
        return route.fulfill({ json: { id, title, is_main_chat: false } });
      }
      if (request.method() === "GET" && path.includes("/conversations/")) {
        if (proposed) verified = true;
        const listed = scenario === "rename" ? { id: target, title } : scenario === "preserve-input" ? { id: turns[0], title: "First chat" } : null;
        return route.fulfill({ json: { conversations: proposed && listed ? [{ ...listed, is_main_chat: false, status: "active" }] : [] } });
      }
      return route.fallback();
    });
    const composer = page.getByRole("textbox", { name: "Message One" });
    const send = async (text: string) => {
      await composer.fill(text);
      await page.getByRole("button", { name: "Send message", exact: true }).click();
    };
    await send("Manage my chat");
    await expect(page.getByText("Ready to review", { exact: true })).toBeVisible();
    const card = page.getByTestId("specialist-directive-card");
    if (scenario === "rename") {
      await expect.poll(() => verified).toBe(true);
      await expect(card).toHaveCount(0);
      expect(patches).toEqual([]);
    } else {
      await expect(card).toContainText(title);
      expect(reads).toEqual([]);
      if (scenario === "preserve-input") await composer.fill("Keep this local draft");
      await card.getByTestId("specialist-directive-confirm").click();
      await expect(card).toHaveCount(0);
      if (scenario === "preserve-input") {
        // Leaving a saved chat parks its unsent draft there: the other chat opens clean, and going back restores it.
        await expect(page.getByText("Saved thread", { exact: true })).toBeVisible();
        await expect(composer).toHaveValue("");
        await page.getByRole("button", { name: "Open chat history", exact: true }).click();
        await page.getByRole("button", { name: /^First chat/ }).click();
        await expect(page.getByText("Ready to review", { exact: true })).toBeVisible();
        await expect(composer).toHaveValue("Keep this local draft");
      } else if (scenario === "draft") {
        expect(patches).toEqual([]);
        await send("First message in budget chat");
        await expect.poll(() => patches.length).toBe(1);
        expect(turns[1]).not.toEqual(turns[0]);
        expect(patches).toEqual([{ id: turns[1], title }]);
      } else {
        // A successful selection also checks current connector reviews outside the transcript cache.
        expect(reads).toEqual(scenario === "open" ? ["?limit=30", "?limit=1"] : ["?limit=30"]);
        if (scenario === "open") await expect(page.getByText("Saved thread", { exact: true })).toBeVisible();
        else {
          await expect(page.getByText("Saved thread", { exact: true })).toHaveCount(0);
          await expect(page.getByText("Ready to review", { exact: true })).toBeVisible();
        }
      }
    }
    expect(writes).toEqual([]);
  });
}

async function measureRenameToast(page: Page, message: string, actionable: boolean) {
  const toast = page.locator("[data-sonner-toast]").filter({ hasText: message });
  await expect(toast).toBeInViewport({ ratio: 1 });
  const [geometry, prompt, answer, composer] = await Promise.all([
    toast.evaluate(node => {
      const rect = node.getBoundingClientRect();
      const action = node.querySelector("[data-action]");
      const button = action?.getBoundingClientRect();
      const controls = document.querySelectorAll('.agent-chat-header button, .agent-chat-header [role="button"]');
      const overlap = Array.from(controls).some(control => {
        const box = control.getBoundingClientRect();
        return box.width > 0 && box.height > 0 && box.top < rect.bottom && box.bottom > rect.top &&
          box.left < rect.right && box.right > rect.left;
      });
      const title = node.querySelector("[data-title]")!;
      return {
        bottom: rect.bottom, height: rect.height, overlap,
        clipped: title.scrollWidth > title.clientWidth + 1 || title.scrollHeight > title.clientHeight + 1,
        button: button && {
          width: button.width, height: button.height,
          hittable: [-21, 21].every(deltaX => [-21, 21].every(deltaY => action?.contains(
            document.elementFromPoint(button.left + button.width / 2 + deltaX, button.top + button.height / 2 + deltaY),
          ))),
          inset: Math.min(button.top - rect.top, rect.bottom - button.bottom,
            button.left - rect.left, rect.right - button.right),
          textGap: button.left - title.getBoundingClientRect().right,
        },
      };
    }),
    page.getByText("Rename Travel plans to Trip budget", { exact: true }).boundingBox(),
    page.getByText("Renamed your chat to Trip budget.", { exact: true }).boundingBox(),
    page.getByRole("textbox", { name: "Message One" }).boundingBox(),
  ]);
  expect(geometry.clipped).toBe(false);
  expect(geometry.overlap).toBe(false);
  if (actionable) {
    expect(geometry.button!.width).toBeGreaterThanOrEqual(44);
    expect(geometry.button!.height).toBeGreaterThanOrEqual(44);
    expect(geometry.button!.hittable).toBe(true);
    expect(geometry.button!.inset).toBeGreaterThanOrEqual(0);
    expect(geometry.button!.textGap).toBeGreaterThanOrEqual(0);
  }
  const toastGap = prompt!.y - geometry.bottom;
  const composerGap = composer!.y - (answer!.y + answer!.height);
  expect(toastGap).toBeGreaterThan(0);
  expect(composerGap).toBeGreaterThan(0);
  return { ...geometry, toastGap, composerGap };
}

for (const width of [390, 1280]) for (const theme of ["light", "dark"] as const) {
  for (const stale of [false, true]) {
    test(`chat rename Undo at ${width}px ${theme} · ${stale ? "stale receipt" : "verified restore"}`, async ({ page }, testInfo) => {
      await page.emulateMedia({ colorScheme: theme });
      await page.route("**/*", route => route.abort());
      const target = "trip-2026";
      const revision = "290706c1-eaec-48d5-909a-ec99a211851a";
      const title = "Trip budget";
      const previous = "Travel plans";
      const row = { id: target, title, is_main_chat: false, status: "active", message_count: 2, updated_at: new Date().toISOString() };
      const { turns, writes } = await openNativeChat(page, () =>
        frame("message", { author: "one", content: { parts: [{ text: "Renamed your chat to Trip budget." }] } }) +
        frame("client_directive", { id: "chat-rename", kind: "action", payload: {
          actionId: "chat.rename_conversation", type: "chat.renamed", conversationId: target,
          title, undoable: true, titleRevision: revision,
        } }) + frame("done", {}), width);
      await page.evaluate(dark => document.documentElement.classList.toggle("dark", dark), theme === "dark");

      const patches: { path: string; body: unknown }[] = [];
      const history = "/api/one/agent-chat/conversations/";
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      let verifying = false;
      let restored = false;
      let readBack = false;
      await page.route("**/api/one/agent-chat/conversations/**", async route => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        if (request.method() === "PATCH") {
          patches.push({ path, body: request.postDataJSON() });
          if (stale) return route.fulfill({ status: 409, json: { detail: "Rename receipt expired" } });
          restored = true;
          return route.fulfill({ json: { ...row, title: previous, title_revision: null, undoable: false } });
        }
        if (request.method() !== "GET" || !turns.length) return route.fallback();
        verifying = true;
        await gate;
        if (restored) readBack = true;
        return route.fulfill({ json: { conversations: [
          { ...row, id: turns[0], is_main_chat: true, title: "One" },
          { ...row, id: "different-trip" },
          { ...row, title_revision: restored ? null : revision, title: restored ? previous : title },
        ] } });
      });
      await page.getByRole("textbox", { name: "Message One" }).fill("Rename Travel plans to Trip budget");
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      const undo = page.getByRole("button", { name: "Undo", exact: true });
      await expect.poll(() => verifying).toBe(true);
      await expect(undo).toHaveCount(0);
      expect(patches).toEqual([]);
      release();
      await expect(undo).toBeInViewport({ ratio: 1 });
      await expect(page.locator("body")).not.toContainText(revision);
      await undo.click({ trial: true });
      const before = await measureRenameToast(page, "Agent chat renamed.", true);
      if (!stale) await page.screenshot({ path: testInfo.outputPath("undo.png"), animations: "disabled" });
      await undo.click();
      const result = stale ? "Couldn’t verify Undo. Check the name in Chat History." : "Chat name restored.";
      await expect(page.getByText(result, { exact: true })).toBeVisible();
      await expect(undo).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath(stale ? "conflict.png" : "restored.png"), animations: "disabled" });
      const after = await measureRenameToast(page, result, false);
      fs.writeFileSync(testInfo.outputPath("rename-geometry.json"), JSON.stringify({ width, theme, stale, before, after }));
      if (stale) await expect(page.getByText("Chat name restored.")).toHaveCount(0);
      else {
        expect(readBack).toBe(true);
        await page.getByRole("button", { name: "Open chat history", exact: true }).click();
        await expect(page.getByRole("button", { name: /^Travel plans\b/ })).toBeVisible();
      }
      expect(patches).toEqual([{ path: history + target, body: { undo_title_revision: revision } }]);
      expect(writes).toEqual([]);
    });
  }
}

for (const theme of ["light", "dark"] as const) {
  for (const width of [390, 1280]) {
    test(`first-chat workspace ${width}px ${theme}`, async ({ page }) => {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
      await page.emulateMedia({ colorScheme: theme });
      const errors: string[] = [];
      const reads: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      page.on("console", msg => { if (msg.type() === "error") errors.push(msg.text()); });
      await page.route("**/*", route => {
        const url = new URL(route.request().url());
        if (url.origin !== "http://localhost") return route.abort();
        if (url.pathname === "/new-chat-fixture") return route.fulfill({
          contentType: "text/html; charset=utf-8",
          body: `<!doctype html><html class="${theme}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><div id="root"></div><script>${script.replace(/<\/script/gi, "<\\/script")}</script></html>`,
        });
        if (["fetch", "xhr"].includes(route.request().resourceType())) reads.push(url.pathname);
        return route.fulfill({ json: {} });
      });
      const url = "http://localhost/new-chat-fixture?vault=1&typing=1&feedback=1";
      await page.goto(url);
      await expect(page.getByTestId("agent-chat-suggestions")).toBeVisible();
      await page.waitForLoadState("networkidle");
      const baseline = reads.splice(0);
      await page.goto(url + "&firstChat=1");
      const greeting = page.getByRole("region", { name: "Name your private agent" });
      await expect(greeting).toBeInViewport({ ratio: 1 });
      await expect(greeting.getByRole("button")).toHaveText(["One", "Jack", "Sam", "Custom"]);
      await expect(page.getByTestId("agent-chat-composer")).toBeInViewport();
      await page.waitForLoadState("networkidle");
      const remaining = [...baseline];
      for (const call of reads) {
        expect(remaining, "first chat added " + call).toContain(call);
        remaining.splice(remaining.indexOf(call), 1);
      }
      expect(errors).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      const proof = process.env.ONBOARDING_PROOF_DIR;
      if (proof) await page.screenshot({ path: `${proof}/workspace-${width}-${theme}.png` });
    });
  }
}
