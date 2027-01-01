// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** Signs in to the real app. The website and the browser are stand-ins, see `test:window`. */

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import electron from "electron";
import { _electron } from "playwright";

const SITE = "http://127.0.0.1:41999";
const BACK = "/one/profile/google/oauth/return";

let app;
let page;
let profile;
const seen = [];
const site = http.createServer(async (request, response) => {
  let body = "";
  for await (const part of request) body += part;
  const { url, method, headers } = request;
  seen.push({ url, method, headers, body });
  if (url === "/api/auth/desktop/exchange") return response.end('{"custom_token":"token"}');
  if (url === "/api/stream") {
    response.setHeader("content-type", "text/event-stream");
    response.write("first");
    return setTimeout(() => response.end("last"), 500);
  }
  response.setHeader("set-cookie", "session=1");
  response.end(`answer to ${body}`);
});

before(async () => {
  await new Promise((done) => site.listen(41999, "127.0.0.1", done));
  profile = await mkdtemp(path.join(tmpdir(), "one-desktop-"));
  app = await _electron.launch({
    executablePath: electron,
    args: [path.resolve(import.meta.dirname, ".."), `--user-data-dir=${profile}`],
  });
  page = await app.firstWindow();
  await app.evaluate(({ shell }) => {
    globalThis.opened = [];
    shell.openExternal = async (address) => void globalThis.opened.push(address);
  });
});

after(async () => {
  await app?.close();
  site.close();
  await rm(profile, { recursive: true, force: true });
});

const ask = (address, options) =>
  page.evaluate(
    async ([address, options]) => {
      const answer = await fetch(address, options).catch(() => null);
      return answer && { status: answer.status, text: await answer.text() };
    },
    [address, options],
  );

async function openedInBrowser() {
  for (let tries = 0; tries < 50; tries++) {
    const address = await app.evaluate(() => globalThis.opened.pop());
    if (address) return new URL(address);
    await page.waitForTimeout(100);
  }
  throw new Error("Nothing was opened in the browser");
}

test("without an account nothing leaves this computer", async () => {
  assert.equal((await ask("/api/anything")).status, 404);
  assert.equal(await ask("https://agent.run.app/"), null);
  assert.deepEqual(seen, []);
});

test("the browser signs the app in, once, and only with the right state", async () => {
  const signedIn = page.evaluate(() => window.__HUSHH_DESKTOP__.account.signIn());
  const { origin, pathname, searchParams } = await openedInBrowser();
  assert.equal(origin + pathname, `${SITE}/desktop/sign-in`);
  const done = (state) =>
    fetch(
      `http://127.0.0.1:${searchParams.get("port")}/done?${new URLSearchParams({ code: `dsc_${"a".repeat(43)}`, state })}`,
    );
  assert.equal((await done("w".repeat(43))).status, 404);
  assert.equal((await done(searchParams.get("state"))).status, 200);
  assert.deepEqual(await signedIn, { customToken: "token" });
  assert.ok(JSON.parse(seen.at(-1).body).code_verifier);
  await assert.rejects(done(searchParams.get("state")));
});

test("cancelling ends the wait for the browser", async () => {
  const signedIn = page.evaluate(() => window.__HUSHH_DESKTOP__.account.signIn());
  await openedInBrowser();
  await page.evaluate(() => window.__HUSHH_DESKTOP__.account.cancel());
  assert.deepEqual(await signedIn, { cancelled: true });
});

test("a signed-in page reaches One's website, without cookies and as it arrives", async () => {
  await page.evaluate(() => window.__HUSHH_DESKTOP__.account.report("someone"));
  const headers = { authorization: "Bearer token" };
  const answer = await ask("/api/mail?page=2", { method: "POST", body: "a question", headers });
  assert.deepEqual(answer, { status: 200, text: "answer to a question" });
  await ask("/api/mail");
  const [first, second] = seen.slice(-2);
  assert.equal(first.url, "/api/mail?page=2");
  assert.equal(first.headers.authorization, "Bearer token");
  assert.equal(first.headers.origin, SITE);
  assert.equal(second.headers.cookie, undefined);

  const gap = await page.evaluate(async () => {
    const reader = (await fetch("/api/stream")).body.getReader();
    await reader.read();
    const start = performance.now();
    await reader.read();
    return performance.now() - start;
  });
  assert.ok(gap > 200, `The parts came together, ${gap} ms apart`);
});

test("the page hears when the screen locks", async () => {
  const heard = page.evaluate(
    () => new Promise((done) => window.__HUSHH_DESKTOP__.account.onLock(() => done(true))),
  );
  await page.waitForTimeout(100);
  await app.evaluate(({ powerMonitor }) => void powerMonitor.emit("lock-screen"));
  assert.equal(await heard, true);
});

test("Google opens in the browser, and its answer comes back to the same popup", async () => {
  const opening = app.waitForEvent("window");
  await page.evaluate(
    (back) => {
      const popup = window.open("about:blank", "google", "popup=yes,width=520,height=720");
      popup.sessionStorage.setItem("attempt", "1");
      popup.location.replace(
        `https://accounts.google.com/o/oauth2/v2/auth?state=abc&redirect_uri=${encodeURIComponent(back)}`,
      );
    },
    SITE + BACK,
  );
  const popup = await opening;
  const { pathname, searchParams } = await openedInBrowser();
  assert.equal(pathname, "/desktop/open");
  const app127 = `http://127.0.0.1:${searchParams.get("port")}`;
  const key = searchParams.get("key");
  const go = await fetch(`${app127}/go?key=${key}`, { redirect: "manual" });
  assert.equal(new URL(go.headers.get("location")).hostname, "accounts.google.com");
  const come = (query) =>
    fetch(`${app127}/return?${new URLSearchParams({ key, to: `${BACK}?${query}` })}`);
  assert.equal((await come("code=1&state=other")).status, 410);
  assert.equal((await come("code=1&state=abc")).status, 200);
  await popup.waitForURL(`hussh-app://one.local${BACK}?code=1&state=abc`, { waitUntil: "commit" });
});
