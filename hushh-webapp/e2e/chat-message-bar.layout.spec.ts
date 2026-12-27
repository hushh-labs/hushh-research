import { expect, test } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { productFontStyle, stripAppFontFaces } from "./fixtures/product-font";

let script: string;
let css: string;
let directory: string;
test.beforeAll(async () => {
  test.setTimeout(120_000);
  const root = process.cwd();
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "chat-message-bar-"));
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
});
test.afterAll(() => { if (directory) fs.rmSync(directory, { recursive: true, force: true }); });

const LONG_ANSWER = [
  ...Array.from({ length: 16 }, (_, i) => `Meeting ${i + 1} overlaps the growth sync, so choose one to keep.`),
  "| Date | Account | Sender | Subject | Link |\n|---|---|---|---|---|\n" + Array.from({ length: 5 }, (_, i) =>
    `| Dec ${20 + i}, 2026 | owner.with.a.long.name@example.test | notifications@long-company-name.example | Plan ${i + 1} | [Open in Gmail](https://mail.example.test/${i}) |`).join("\n"),
  ...Array.from({ length: 12 }, (_, i) => `Closing note ${i + 1} about free time on the calendar.`),
].join("\n\n");

for (const width of [390, 1280]) for (const theme of ["light", "dark"] as const)
  test(`nothing in Chat shows behind, beside or below the message bar at ${width}px ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    // The bar's moving light would change the picture on its own.
    await page.emulateMedia({ reducedMotion: "reduce" });
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin !== "http://localhost") return route.abort();
      if (url.pathname === "/new-chat-fixture") return route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<!doctype html><html class="${theme}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><div id="root"></div><script>${script.replace(/<\/script/gi, "<\\/script")}</script></html>`,
      });
      if (url.pathname.includes("/conversations/")) return route.fulfill({ json: { conversations: [
        { id: "pinned-main", title: "One", status: "active", is_main_chat: true, message_count: 2, updated_at: new Date().toISOString() },
      ] } });
      if (url.pathname.endsWith("/history/pinned-main")) return route.fulfill({ json: { conversation_id: "pinned-main", messages: [
        { id: "ask", role: "user", status: "complete", conversation_id: "pinned-main", content: "What is on this week?" },
        { id: "answer", role: "assistant", status: "complete", conversation_id: "pinned-main", content: LONG_ANSWER },
      ] } });
      return route.fulfill({ json: {} });
    });
    // On phones Chat stays mounted between tabs, which changes what the shell reserves.
    await page.goto(`http://localhost/new-chat-fixture?vault=1&typing=1&feedback=1&bar=1&shell=1${width === 390 ? "&retained=1" : ""}`);
    const transcript = page.getByRole("region", { name: "Agent conversation history" });
    const bar = page.locator('[data-app-bottom-shell] [data-agent-dock-surface="text"]');
    await expect(transcript.getByText("Closing note 12", { exact: false })).toBeVisible();
    await expect(page.getByRole("navigation").last()).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const settle = () => page.evaluate(async () => {
      for (let still = 0, last = ""; still < 6;) {
        await new Promise(requestAnimationFrame);
        const now = [...document.querySelectorAll('[data-app-bottom-shell], [data-agent-dock-surface]')]
          .map(node => JSON.stringify(node.getBoundingClientRect())).join();
        still = now === last ? still + 1 : 0;
        last = now;
      }
    });
    /** The bar's part of the screen, once two pictures in a row are the same. */
    const band = async () => {
      const top = Math.floor((await bar.boundingBox())!.y);
      const shot = () => page.screenshot({ clip: { x: 0, y: top, width, height: 844 - top }, animations: "disabled", caret: "hide" });
      let last = await shot();
      await expect.poll(async () => {
        const next = await shot();
        const still = next.equals(last);
        last = next;
        return still;
      }, { message: "the message bar comes to rest", intervals: [50] }).toBe(true);
      return last;
    };
    // A line of text, an address in a table and a link, each placed right under the bar.
    for (const [name, line] of [
      ["text", transcript.getByText("Meeting 9 overlaps", { exact: false })],
      ["address", transcript.getByText("owner.with.a.long.name@example.test").nth(2)],
      ["link", transcript.getByRole("link", { name: "Open in Gmail" }).nth(3)],
    ] as const) {
      const behind = async () => {
        const [row, dock] = [(await line.boundingBox())!, (await bar.boundingBox())!];
        return row.y + row.height / 2 - (dock.y + dock.height / 2);
      };
      await transcript.evaluate((node, by) => { node.scrollTop += by; }, await behind());
      await settle();
      expect(Math.abs(await behind()), `${name} is under the bar`).toBeLessThan(12);
      const shown = await band();
      await transcript.evaluate(node => { (node.firstElementChild as HTMLElement).style.visibility = "hidden"; });
      const empty = await band();
      await transcript.evaluate(node => { (node.firstElementChild as HTMLElement).style.visibility = ""; });
      expect(shown.equals(empty), `the bar area looks the same with and without the ${name} behind it`).toBe(true);
    }
    // A tap on the covered link does nothing. The same link works once it is in view.
    const link = transcript.getByRole("link", { name: "Open in Gmail" }).nth(3);
    const tap = async () => {
      const box = (await link.boundingBox())!;
      const point = { clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 };
      return link.evaluate((node, at) => {
        let opened = 0;
        const open = window.open;
        window.open = () => { opened += 1; return null; };
        node.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, ...at }));
        window.open = open;
        return opened;
      }, point);
    };
    expect(await tap(), "a covered link opens nothing").toBe(0);
    await transcript.evaluate(node => { node.scrollTop += 300; });
    await settle();
    expect(await tap(), "a link in view opens").toBe(1);
    // At the end, everything is above the bar with one clear gap.
    await transcript.evaluate(node => { node.scrollTop = node.scrollHeight; });
    await settle();
    const last = (await transcript.locator('[data-message-id="answer"]').boundingBox())!;
    const gap = (await bar.boundingBox())!.y - (last.y + last.height);
    // Room for the 50 px "Jump to latest" slot and one reading gap, and nothing twice.
    expect(gap, "space between the last message and the bar").toBeGreaterThanOrEqual(66);
    expect(gap, "space between the last message and the bar").toBeLessThanOrEqual(124);
    expect(await transcript.locator("[data-agent-table-scroll]").evaluate(box => box.scrollWidth - box.clientWidth)).toBeLessThanOrEqual(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    expect(errors).toEqual([]);
  });
