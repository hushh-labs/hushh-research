import { mountBrowserFixtureModule, readBrowserFixtureModule, type BrowserFixtureModule } from "./fixtures/browser-fixture-module";
import { chromium, expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  awaitProductFont,
  productFontStyle,
  stripAppFontFaces,
} from "./fixtures/product-font";

// The shipped SMS panel and product CSS, with local action callbacks. Fan-out,
// identity readiness and notification delivery contracts have separate tests.
let css: string;
let script: BrowserFixtureModule;
let soundScript: string;
let fixtureOutputDirectory: string | null = null;
test.beforeAll(async () => {
  const root = process.cwd();
  const { build } = await import("vite");
  const { Scanner } = await import("@tailwindcss/oxide");
  const scanner = new Scanner({});
  const candidates = new Set<string>();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "sms-flow-"));
  fixtureOutputDirectory = outDir;
  await build({
    configFile: false,
    publicDir: false,
    logLevel: "error",
    plugins: [
      {
        // This web-only fixture does not initialize native presentation or auth.
        name: "sms-web-presentation-boundary",
        enforce: "pre",
        resolveId(id) {
          if (/(?:^|\/)native-location-workspace(?:\.tsx)?$/.test(id.replaceAll("\\", "/"))) return "\0sms-web-presentation";
        },
        load(id) {
          if (id === "\0sms-web-presentation") return "export const NativeLocationLayer = ({children}) => children; export const useNativeLocationEnabled = () => false;";
        },
      },
      {
        name: "fixture-css-candidates",
        transform(source, id) {
          if (!id.includes("node_modules") && /\.[tj]sx?$/.test(id)) {
            for (const candidate of scanner.scanFiles([
              { content: source, extension: "tsx" },
            ]))
              candidates.add(candidate);
          }
        },
      },
    ],
    oxc: { jsx: { runtime: "automatic" } },
    resolve: { alias: { "@hushh/morphy": root + "/packages/morphy/src", "@": root } },
    define: {
      "process.env.NODE_ENV": JSON.stringify("production"),
      "process.env": "{}",
    },
    build: {
      outDir,
      emptyOutDir: false,
      lib: {
        entry: path.join(root, "e2e/fixtures/sms-flow.tsx"),
        name: "Fixture",
        formats: ["es"],
        fileName: () => "fixture.js",
      },
    },
  });
  script = readBrowserFixtureModule(outDir);
  await build({
    configFile: false, publicDir: false, logLevel: "error",
    build: {
      outDir, emptyOutDir: false,
      lib: {
        entry: path.join(root, "lib/one-location/notification-sound.ts"),
        name: "SmsSound", formats: ["iife"], fileName: () => "sound.js",
      },
    },
  });
  soundScript = fs.readFileSync(path.join(outDir, "sound.js"), "utf8");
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
              ? path.join(
                  root,
                  "node_modules/tw-animate-css/dist/tw-animate.css",
                )
              : path.resolve(base, id);
        return {
          path: file,
          base: path.dirname(file),
          content: fs.readFileSync(file, "utf8"),
        };
      },
    },
  );
  const globalCss = process.env.LOCATION_SHIPPED_CSS_FILE
    ? fs.readFileSync(path.resolve(process.env.LOCATION_SHIPPED_CSS_FILE), "utf8")
    : compiler.build([...candidates]);
  css =
    stripAppFontFaces(globalCss) +
    productFontStyle() +
    fs
      .readdirSync(outDir)
      .filter((name) => name.endsWith(".css"))
      .map((name) => fs.readFileSync(path.join(outDir, name), "utf8"))
      .join("\n");
});

test.afterAll(() => {
  if (!fixtureOutputDirectory) return;
  const target = path.resolve(fixtureOutputDirectory);
  if (path.dirname(target) !== path.resolve(os.tmpdir()) ||
      !/^sms-flow-[a-zA-Z0-9]+$/.test(path.basename(target))) {
    throw new Error("Unexpected SMS fixture output directory");
  }
  fs.rmSync(target, { recursive: true, force: true });
});

test("Chrome autoplay blocking uses the system fallback, then a gesture primes later push audio", async ({}, testInfo) => {
  test.skip(testInfo.project.name !== "chromium", "Chromium autoplay policy and CDP without synthetic user activation");
  const browser = await chromium.launch({ args: ["--autoplay-policy=document-user-activation-required"] });
  try {
    const page = await browser.newPage();
    await page.goto("data:text/html,<button>Open One</button>");
    const cdp = await page.context().newCDPSession(page);
    // page.evaluate grants transient user activation and would hide this bug.
    const evaluateWithoutGesture = async (expression: string) => {
      const result = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, userGesture: false });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
      return result.result.value;
    };
    await evaluateWithoutGesture(`
      window.createdContexts = [];
      window.toneConnections = 0;
      window.vibrationCalls = 0;
      window.vibrationStopped = false;
      Object.defineProperty(navigator, "vibrate", { configurable: true, value: (pattern) => { window.vibrationCalls++; window.vibrationStopped = pattern === 0; return true; } });
      const NativeAudio = window.AudioContext;
      window.AudioContext = class extends NativeAudio {
        constructor() { super(); window.createdContexts.push(this); }
        createOscillator() {
          const tone = super.createOscillator();
          const connect = tone.connect.bind(tone), disconnect = tone.disconnect.bind(tone);
          let connected = false;
          tone.connect = (...args) => { if (!connected) window.toneConnections++; connected = true; return connect(...args); };
          tone.disconnect = () => { if (connected) window.toneConnections--; connected = false; disconnect(); };
          return tone;
        }
      };
      ${soundScript}
      window.releaseSound = SmsSound.installOneLocationNotificationSound();
    `);
    expect(await evaluateWithoutGesture(`SmsSound.playOneLocationNotificationSound("sos")`)).toBe(false);
    expect(await evaluateWithoutGesture("window.toneConnections")).toBe(0);
    expect(await evaluateWithoutGesture("window.vibrationCalls")).toBe(1);
    await evaluateWithoutGesture("SmsSound.stopOneLocationNotificationSound()");
    expect(await evaluateWithoutGesture("window.vibrationStopped")).toBe(true);
    await page.getByRole("button", { name: "Open One" }).click();
    await expect.poll(() => evaluateWithoutGesture("window.createdContexts[0].state")).toBe("running");
    expect(await evaluateWithoutGesture(`SmsSound.playOneLocationNotificationSound("sos", "active")`)).toBe(true);
    expect(await evaluateWithoutGesture("window.toneConnections")).toBe(1);
    await evaluateWithoutGesture(`SmsSound.stopOneLocationNotificationSound("unrelated")`);
    expect(await evaluateWithoutGesture("window.toneConnections")).toBe(1);
    await evaluateWithoutGesture(`SmsSound.stopOneLocationNotificationSound("active")`);
    expect(await evaluateWithoutGesture("window.toneConnections")).toBe(0);
    expect(await evaluateWithoutGesture(`SmsSound.playOneLocationNotificationSound("sos", "next")`)).toBe(true);
    // Backgrounding is not recipient acknowledgement. Disposing the owning
    // session still releases sound immediately.
    await evaluateWithoutGesture(`window.dispatchEvent(new Event("pagehide"))`);
    expect(await evaluateWithoutGesture("window.toneConnections")).toBe(1);
    await evaluateWithoutGesture("window.releaseSound()");
    expect(await evaluateWithoutGesture("window.toneConnections")).toBe(0);
    await expect.poll(() => evaluateWithoutGesture("window.createdContexts[0].state")).toBe("closed");
  } finally {
    await browser.close();
  }
});

test("pending recipient metadata keeps the mobile SMS composer usable without diagnostic clutter", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 393, height: 852 });
  await page.setContent(`<html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body data-readiness="mixed"><div id="root"></div></body></html>`);
  await mountBrowserFixtureModule(page, script);
  await awaitProductFont(page);
  await expect(page.getByText("8 contacts · Live location")).toBeVisible();
  await expect(page.locator("details")).toHaveCount(0);
  await expect(page.getByText(/needs? attention|contacts ready|account verification|unlock once|Roopmann Varadharaj/i)).toHaveCount(0);
  await expect(page.getByText("0/140", { exact: true })).toBeVisible();
  await expect(page.getByText("Alert your SMS Circle with live location", { exact: true })).toBeVisible();
  await expect(page.getByText(/Hold Send for 2 seconds/)).toHaveCount(0);
  const send = page.getByTestId("sos-send-custom-message");
  await page.getByRole("button", { name: "Need help now" }).click();
  await expect(page.getByText("Alert your SMS Circle with your message and live location", { exact: true })).toBeVisible();
  await send.scrollIntoViewIfNeeded();
  await expect(send).toBeVisible();
  await expect(send).toBeEnabled();
  expect((await send.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await expect(page.getByText("Alert active", { exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("sms-mixed-readiness.png"), fullPage: true });
});

for (const dark of [false, true]) {
  for (const width of [320, 360, 393, 430, 620, 621, 768, 1024, 1440]) {
    test(`scoped SOS empty-contact title and primary recovery at ${width}px ${dark ? "dark" : "light"}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 852 });
      await page.setContent(`<html class="${dark ? "dark" : ""}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body data-readiness="empty"><div id="root"></div></body></html>`);
      await mountBrowserFixtureModule(page, script);
      await awaitProductFont(page);
      const title = page.getByRole("heading", { name: "SMS", exact: true, level: 1 });
      const add = page.getByRole("button", { name: "Add emergency contacts" });
      await expect(page.getByText(/Safe preview\. No alert will be sent/)).toBeVisible();
      await expect(page.locator('a[href^="tel:"]')).toHaveCount(0); // No verified country in this fixture.
      const measured = await page.evaluate(() => {
        const values = (element: Element) => {
          const style = getComputedStyle(element);
          return { family: style.fontFamily, size: style.fontSize, line: style.lineHeight, weight: style.fontWeight };
        };
        return {
          title: values(document.querySelector("h1")!),
          add: values(document.querySelector("button")!),
          addHeight: document.querySelector("button")!.getBoundingClientRect().height,
          overflow: document.documentElement.scrollWidth - innerWidth,
        };
      });
      await expect(title).toBeVisible();
      await expect(add).toBeVisible();
      expect(measured.title).toMatchObject({ size: "16px", line: "22px", weight: "600" });
      expect(measured.title.family).toContain("Google Sans Flex");
      expect(measured.add).toMatchObject({ size: "12px", line: "18px", weight: "550" });
      expect(measured.addHeight).toBeGreaterThanOrEqual(52);
      expect(measured.overflow).toBeLessThanOrEqual(1);
      if (width === 320) {
        const enlarged = await add.evaluate((button) => {
          button.style.setProperty("--type-button-label-size", "34px");
          const label = Array.from(button.childNodes).find((node) => node.nodeType === Node.TEXT_NODE)!;
          const range = document.createRange();
          range.selectNodeContents(label);
          const text = range.getBoundingClientRect();
          const box = button.getBoundingClientRect();
          return { fits: text.left >= box.left && text.right <= box.right && text.top >= box.top && text.bottom <= box.bottom, height: box.height, line: parseFloat(getComputedStyle(button).lineHeight) };
        });
        expect(enlarged.fits).toBe(true);
        expect(enlarged.line).toBeGreaterThan(43);
        expect(enlarged.height).toBeGreaterThan(measured.addHeight);
      }
      await add.click();
      await expect(page.locator("body")).toHaveAttribute("data-edited-contacts", "true");
      await expect(page.locator("body")).not.toHaveAttribute("data-sent-count");
    });
  }
}

for (const dark of [false, true]) {
  for (const width of [393, 620, 621, 1440]) {
    test(`scoped SOS active composer roles at ${width}px ${dark ? "dark" : "light"}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 852 });
      await page.setContent(`<html class="${dark ? "dark" : ""}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div></body></html>`);
      await mountBrowserFixtureModule(page, script);
      await awaitProductFont(page);
      const measured = await page.evaluate(() => {
        const values = (element: Element) => {
          const style = getComputedStyle(element);
          return { family: style.fontFamily, size: style.fontSize, line: style.lineHeight, weight: style.fontWeight };
        };
        return {
          subtitle: values(document.querySelector("header p")!),
          preset: values(document.querySelector('button[aria-pressed]')!),
          input: values(document.querySelector("#sos-short-message")!),
          status: values(document.querySelector('[data-testid="sos-status-label"]')!),
          sms: values(document.querySelector('[data-location-type-role="sms-display"]')!),
        };
      });
      expect(measured.subtitle).toMatchObject({ size: "12px", line: "18px", weight: "400" });
      expect(measured.preset).toMatchObject({ size: "12px", line: "18px", weight: "550" });
      expect(measured.input).toMatchObject({ size: width <= 620 ? "16px" : "14px", line: "22px", weight: "400" });
      expect(measured.status).toMatchObject({ size: "13px", line: "18px", weight: "600" });
      expect(measured.sms).toMatchObject({ size: "28px", line: "36px", weight: "600" });
      for (const role of Object.values(measured)) expect(role.family).toContain("Google Sans Flex");
    });
  }
}

for (const dark of [false, true]) {
  for (const width of [390, 1280]) {
    test(`large SMS Circle summaries fit at ${width}px ${dark ? "dark" : "light"}`, async ({ page }, testInfo) => {
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.setViewportSize({ width, height: 900 });
      await page.setContent(`<html class="${dark ? "dark" : ""}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}body{margin:0;padding:16px;background:var(--background);color:var(--foreground)}#root{max-width:760px;margin:auto}</style></head><body data-recipient-count="20" data-dispatch-status="sent"><div id="root"></div></body></html>`);
      await mountBrowserFixtureModule(page, script);
      await awaitProductFont(page);
      expect(errors).toEqual([]);
      const summary = page.getByTestId("sos-recipient-summary");
      await expect(summary).toHaveText("Send an alert to your SMS Circle");
      const edit = page.getByRole("button", { name: "Edit emergency contacts" });
      const geometry = await summary.evaluate(node => {
        const box = node.getBoundingClientRect();
        return { right: box.right, height: box.height, line: parseFloat(getComputedStyle(node).lineHeight), overflow: document.documentElement.scrollWidth - innerWidth };
      });
      expect(geometry.overflow).toBeLessThanOrEqual(1);
      expect(geometry.height).toBeLessThanOrEqual(3 * geometry.line);
      expect(await edit.evaluate(node => node.getBoundingClientRect().left)).toBeGreaterThanOrEqual(geometry.right);
      await edit.click();
      await expect(page.locator("body")).toHaveAttribute("data-edited-contacts", "true");
      await expect(page.getByText("Alert Contact 1, Contact 2, Contact 3, and 17 more with your live location.", { exact: true })).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath("sms-recipient-summary.png"), fullPage: true });
      // The fixture uses local callbacks only; no emergency alert is sent.
      const hold = page.getByRole("button", { name: /Press and hold for two seconds/ });
      await hold.focus();
      await page.keyboard.down("Space");
      await expect(page.locator("body")).toHaveAttribute("data-sent-count", "1", { timeout: 4_000 });
      await page.keyboard.up("Space");
      await expect(page.getByTestId("sos-status-label")).toHaveText("SMS alert sent to Contact 1, Contact 2, Contact 3, and 17 more.");
      await page.getByRole("button", { name: "Stop SMS alert" }).click();
      await expect(page.getByRole("alertdialog")).toHaveAccessibleName("Stop SMS alert and stop sharing location with Contact 1, Contact 2, Contact 3, and 17 more?");
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    });
  }
}

test("preset, edit, cancel, hold, live receipt and Stop work through real browser events", async ({ page, isMobile, browserName }, testInfo) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await page.setViewportSize({ width: 393, height: 852 });
  await page.setContent(`<html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div></body></html>`);
  await mountBrowserFixtureModule(page, script);
  await awaitProductFont(page);
  const message = page.getByRole("textbox", { name: "Or write your own" });
  const send = page.getByTestId("sos-send-custom-message");
  await page.getByRole("button", { name: "I'm not safe" }).click();
  await expect(message).toHaveValue("I'm not safe");
  await expect(send).toBeEnabled();
  await message.fill("Please come to the entrance");
  await send.click();
  await expect(send).toHaveText("Cancel");
  await expect(page.getByText(/Sending in .* · Tap Cancel/)).toBeVisible();
  await expect(send.getByTestId("sos-send-progress")).toBeVisible();
  await expect(page.getByTestId("sos-sms-progress")).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("sms-send-tap-countdown.png"), fullPage: true });
  await send.click();
  await expect(send).toHaveText("Send · 2s");
  await page.waitForTimeout(2100);
  await expect(page.locator("body")).not.toHaveAttribute("data-sent-count");
  await page.getByRole("button", { name: "Need help now" }).click();
  const rect = await send.boundingBox();
  if (!rect) throw new Error("Send is not visible");
  const x = rect.x + rect.width / 2;
  const y = rect.y + rect.height / 2;
  // Exercise the browser's touch pipeline on mobile Chrome; WebKit/desktop
  // exercise real pointer capture and release through the mouse driver.
  const touch = isMobile && browserName === "chromium"
    ? await page.context().newCDPSession(page)
    : null;
  const press = async () => {
    if (touch) await touch.send("Input.dispatchTouchEvent", {
      type: "touchStart", touchPoints: [{ x, y }],
    });
    else {
      await page.mouse.move(x, y);
      await page.mouse.down();
    }
  };
  const release = async () => {
    if (touch) await touch.send("Input.dispatchTouchEvent", {
      type: "touchEnd", touchPoints: [],
    });
    else await page.mouse.up();
  };
  await press();
  await page.waitForTimeout(1000);
  await expect(send.getByTestId("sos-send-progress")).toBeVisible();
  await expect(page.getByTestId("sos-sms-progress")).toHaveCount(0);
  await expect(page.getByTestId("sos-status-label")).toHaveText("Hold 2 seconds");
  await page.screenshot({ path: testInfo.outputPath("sms-send-hold.png"), fullPage: true });
  await release();
  await expect(send.getByTestId("sos-send-progress")).toHaveCount(0);
  await page.waitForTimeout(2100);
  await expect(page.locator("body")).not.toHaveAttribute("data-sent-count");
  await press();
  await page.waitForTimeout(2100);
  await release();
  await expect(page.getByTestId("sos-status-label")).toHaveText("Alert active");
  await expect(page.locator("body")).toHaveAttribute("data-sent-count", "1");
  await expect(page.locator("body")).toHaveAttribute("data-sent-note", "Need help now");
  await expect(page.getByRole("textbox")).toHaveCount(0);
  await page.getByRole("button", { name: "Stop SMS alert" }).click();
  const stopDialog = page.getByRole("alertdialog");
  await expect(stopDialog).toHaveAttribute("data-location-type-scale", "connect");
  const stopTitle = await stopDialog.getByText("Stop SMS alert?").evaluate((node) => {
    const style = getComputedStyle(node);
    return { family: style.fontFamily, size: style.fontSize, line: style.lineHeight, weight: style.fontWeight };
  });
  expect(stopTitle).toMatchObject({ size: "20px", line: "28px", weight: "600" });
  expect(stopTitle.family).toContain("Google Sans Flex");
  await stopDialog.getByRole("button", { name: "Stop alert", exact: true }).click();
  await expect(message).toBeVisible();
  const sms = page.getByRole("button", { name: /press and hold for two seconds/i });
  await sms.focus();
  await page.keyboard.down("Space");
  await expect(page.getByTestId("sos-sms-progress")).toBeVisible();
  await expect(send.getByTestId("sos-send-progress")).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("sms-circle-hold.png"), fullPage: true });
  await page.keyboard.up("Space");
  await expect(page.getByTestId("sos-sms-progress")).toHaveCount(0);
  await expect(page.getByText("Pick a quick message.")).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  expect(errors).toEqual([]);
});
