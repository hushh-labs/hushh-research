// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** Opens the real app on the exported pages. Run `npm run desktop:build` first. */

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import electron from "electron";
import { _electron } from "playwright";

const LINUX = process.platform === "linux";

let app;
let page;
let profile;
const outside = [];
const problems = [];

before(async () => {
  // One test crashes the page. Linux can save the memory that Chromium reserves for it, over 1 TB,
  // even with a core limit of 0. A limit of 1 stops that, and the app inherits it.
  if (LINUX) execFileSync("prlimit", [`--pid=${process.pid}`, "--core=1:1"]);
  profile = await mkdtemp(path.join(tmpdir(), "one-desktop-"));
  app = await _electron.launch({
    executablePath: electron,
    args: [path.resolve(import.meta.dirname, ".."), `--user-data-dir=${profile}`],
  });
  app.context().on("request", (request) => {
    if (!/^(hussh-app|blob|data):/.test(request.url())) outside.push(request.url());
  });
  page = await app.firstWindow();
  page.on("console", (message) => message.type() === "error" && problems.push(message.text()));
  await app.context().setOffline(true);
  await page.reload();
});

after(async () => {
  await app?.close();
  await rm(profile, { recursive: true, force: true });
});

test("One opens without the internet", async () => {
  assert.equal(new URL(page.url()).host, "one.local");
  await page.getByRole("heading").first().waitFor();
});

test("the security policy lets One's own scripts run and stops others", async () => {
  assert.deepEqual(
    problems.filter((text) => /script-src/.test(text)),
    [],
  );
  const ran = await page.evaluate(() => {
    const script = document.createElement("script");
    script.textContent = "window.injected = true";
    document.head.append(script);
    return "injected" in window;
  });
  assert.equal(ran, false);
});

test("the page has no Node and knows it is in the desktop app", async () => {
  const seen = await page.evaluate(() => ({
    node:
      typeof window.require !== "undefined" || typeof window.process?.versions?.node === "string",
    bridge: window.__HUSHH_DESKTOP__,
  }));
  assert.equal(seen.node, false);
  assert.equal(seen.bridge.bridgeVersion, 1);
});

test("the app answers One's page", async () => {
  const status = await page.evaluate(() => window.__HUSHH_DESKTOP__.getKeyringStatus());
  assert.equal(typeof status.secureAvailable, "boolean");
});

test("the window stays on One", async () => {
  await app.evaluate(({ shell }) => {
    globalThis.opened = [];
    shell.openExternal = async (address) => void globalThis.opened.push(address);
  });
  const before = page.url();
  await page.evaluate(() => void (location.href = "https://example.com/"));
  await page.waitForTimeout(300);
  assert.equal(page.url(), before);
  assert.deepEqual(await app.evaluate(() => globalThis.opened), ["https://example.com/"]);
});

test("closing the window hides it, and starting One again shows it", { skip: LINUX }, async () => {
  const visible = () =>
    app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible());
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  assert.equal(await visible(), false);
  await app.evaluate(({ app }) => void app.emit("second-instance"));
  assert.equal(await visible(), true);
});

test("One can show and save a file it made", async () => {
  const saved = path.join(profile, "note.txt");
  await app.evaluate(
    ({ session }, file) =>
      session.defaultSession.once("will-download", (_event, item) => item.setSavePath(file)),
    saved,
  );
  const preview = app.waitForEvent("window");
  await page.evaluate(() => {
    const url = URL.createObjectURL(new Blob(["hello"], { type: "text/plain" }));
    window.open(url);
    Object.assign(document.createElement("a"), { href: url, download: "note.txt" }).click();
  });
  const opened = await preview;
  await opened.getByText("hello").waitFor();
  await opened.close();
  for (let i = 0; i < 20 && !existsSync(saved); i++) await page.waitForTimeout(100);
  assert.equal(await readFile(saved, "utf8"), "hello");
});

test("a crashed page comes back", async () => {
  await app.evaluate(
    ({ webContents: all }) =>
      new Promise((resolve) => {
        const webContents = all
          .getAllWebContents()
          .find((contents) => contents.getURL().startsWith("hussh-app:"));
        webContents.once("did-finish-load", resolve);
        webContents.forcefullyCrashRenderer();
      }),
  );
});

test("nothing was requested from the internet", () => {
  assert.deepEqual(outside, []);
});

test("where the window was is remembered, and on Linux closing it quits One", async () => {
  const ended = app.waitForEvent("close");
  await app.evaluate(({ app, BrowserWindow }, linux) => {
    if (linux) BrowserWindow.getAllWindows().forEach((window) => window.close());
    else app.quit();
  }, LINUX);
  await ended;
  assert.ok(existsSync(path.join(profile, "window.json")));
});
