// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** What ends a wait for the system browser: cancelling, a newer question, or a closed popup. */

import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import http from "node:http";

const DONE = { code: `dsc_${"a".repeat(43)}` };
let opened = [];
let messages = [];
let checks = [];
let listening = new Set();

const { listen } = http.Server.prototype;
http.Server.prototype.listen = function (...details) {
  listening.add(this);
  this.once("close", () => listening.delete(this));
  return listen.apply(this, details);
};

globalThis.fakeElectron = {
  // Every request waits in `checks` until the test answers it.
  net: {
    fetch: (address, { signal } = {}) =>
      new Promise((resolve, reject) => {
        checks.push({ address, answer: resolve, fail: reject });
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
  },
  shell: { openExternal: async (address) => void opened.push(new URL(address)) },
  dialog: { showMessageBox: async ({ message }) => void messages.push(message) },
  powerMonitor: new EventEmitter(),
  BrowserWindow: { fromWebContents: (page) => page.owner },
};
const { load } = await import("./load.mjs");
const { addAccount } = await load("account/account.ts");
const { addReturns } = await load("account/returns.ts");

const settle = () => new Promise((done) => setTimeout(done, 50));
const found = () => checks.shift().answer(new Response(null, { status: 200 }));
const missing = () => checks.shift().answer(new Response(null, { status: 404 }));

function makeDesktop() {
  const answers = {};
  return {
    answers,
    answer: (name, reply) => void (answers[name] = reply),
    onQuit: () => {},
    show: () => {},
    tell: () => {},
  };
}

/** Like an Electron window: using it after it is gone throws. */
class Popup extends EventEmitter {
  gone = false;
  isDestroyed = () => this.gone;
  close() {
    if (this.gone) throw new TypeError("Object has been destroyed");
    this.gone = true;
    this.emit("closed");
  }
}

beforeEach(() => {
  [opened, messages, checks] = [[], [], []];
  assert.equal(listening.size, 0, "an earlier wait still listens");
});

test("cancelling while One's website is checked ends the sign-in at once", async () => {
  const { answers } = makeDesktopWithAccount();
  const signIn = answers["account:sign-in"]();
  await answers["account:cancel"]();
  assert.deepEqual(await signIn, { cancelled: true });
  await settle();
  assert.deepEqual([opened.length, listening.size], [0, 0]);
});

test("a newer sign-in replaces one that is still checking", async () => {
  const { answers } = makeDesktopWithAccount();
  const first = answers["account:sign-in"]();
  const second = answers["account:sign-in"]();
  assert.deepEqual(await first, { cancelled: true });
  checks.shift();
  found();
  await settle();
  assert.deepEqual([opened.length, listening.size], [1, 1]);
  await answers["account:cancel"]();
  assert.deepEqual(await second, { cancelled: true });
  await settle();
  assert.equal(listening.size, 0);
});

test("cancelling while the code is traded does not sign in", async () => {
  const { answers } = makeDesktopWithAccount();
  const signIn = answers["account:sign-in"]();
  found();
  await settle();
  const { searchParams } = opened[0];
  const query = new URLSearchParams({ ...DONE, state: searchParams.get("state") });
  await fetch(`http://127.0.0.1:${searchParams.get("port")}/done?${query}`);
  await settle();
  assert.match(checks[0].address, /desktop\/exchange$/);
  await answers["account:cancel"]();
  assert.deepEqual(await signIn, { cancelled: true });
});

test("a website that can't be reached says so in plain words", async () => {
  const { answers } = makeDesktopWithAccount();
  const signIn = answers["account:sign-in"]();
  checks.shift().fail(new Error("net::ERR_INTERNET_DISCONNECTED"));
  await assert.rejects(signIn, /Check your connection/);
});

const PHONE = { kind: "phone" };
const back = (address, answer) => {
  const { searchParams } = address;
  const query = new URLSearchParams({ state: searchParams.get("state"), ...answer });
  return fetch(`http://127.0.0.1:${searchParams.get("port")}/done?${query}`);
};

test("a step in the browser comes back with nothing but done", async () => {
  const { answers } = makeDesktopWithAccount();
  await answers["account:report"]("ana-user-id");
  const requestId = "11111111-1111-4111-8111-111111111111";
  const step = answers["account:finish-in-browser"]({ kind: "documents", requestId });
  found();
  await settle();
  const [page] = opened;
  assert.equal(page.origin + page.pathname, "https://one.example/desktop/continue");
  assert.equal(page.searchParams.get("request"), requestId);
  assert.ok(!page.href.includes("ana-user-id"));
  const [salt, hash] = page.searchParams.get("account").split(".");
  const expected = createHash("sha256").update(`${salt}:ana-user-id`).digest("base64url");
  assert.equal(hash, expected);

  assert.equal((await back(page, { code: "done", state: "other" })).status, 404);
  assert.equal((await back(page, { code: "+15555550100" })).status, 404);
  assert.equal((await back(page, DONE)).status, 404);
  const answer = await back(page, { code: "done" });
  assert.equal(answer.status, 200);
  assert.ok(!(await answer.text()).includes("ana-user-id"));
  assert.equal(await step, true);
});

test("a cancelled or replaced step, or one for another account, doesn't count as done", async () => {
  const { answers } = makeDesktopWithAccount();
  const start = answers["account:finish-in-browser"];
  await assert.rejects(start(PHONE), /Sign in/);
  await answers["account:report"]("ana");
  for (const wrong of [null, {}, { kind: "other" }, { kind: "documents", requestId: "../x" }])
    await assert.rejects(start(wrong));
  assert.equal(checks.length, 0);

  const first = start(PHONE);
  const second = start(PHONE);
  assert.equal(await first, false);
  checks.shift();
  found();
  await settle();
  await answers["account:cancel"]();
  assert.equal(await second, false);

  const third = start(PHONE);
  found();
  await settle();
  await answers["account:report"]("ben");
  await back(opened.at(-1), { code: "done" });
  assert.equal(await third, false);
});

test("a browser that never comes back ends the wait after half an hour", async (t) => {
  const { answers } = makeDesktopWithAccount();
  await answers["account:report"]("ana");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const step = answers["account:finish-in-browser"](PHONE);
  found();
  while (!opened.length) await new Promise(setImmediate);
  t.mock.timers.tick(30 * 60_000);
  assert.equal(await step, false);
  t.mock.timers.reset();
  await settle();
});

for (const [name, finish] of [
  ["can't be reached", () => checks.shift().fail(new Error("offline"))],
  ["is too old", missing],
  ["is ready", found],
])
  test(`a popup that closed during the check is left alone when the website ${name}`, async () => {
    const { popup } = openPopup(addReturns(makeDesktop()));
    popup.close();
    finish(); // A throw here would be an unhandled rejection, which fails the test.
    await settle();
    assert.deepEqual([opened.length, messages.length, listening.size], [0, 0, 0]);
  });

test("opening the browser again keeps the popup when the older check fails", async () => {
  const returns = addReturns(makeDesktop());
  const { popup, page } = openPopup(returns);
  const older = checks.shift();
  returns.leave(page, GOOGLE);
  older.fail(new Error("offline"));
  await settle();
  assert.equal(popup.gone, false);
  found();
  await settle();
  assert.deepEqual([opened.length, listening.size], [1, 1]);
  popup.close();
  await settle();
  assert.equal(listening.size, 0);
});

test("a popup that is still open closes when the website can't be reached", async () => {
  const { popup } = openPopup(addReturns(makeDesktop()));
  checks.shift().fail(new Error("offline"));
  await settle();
  assert.equal(popup.gone, true);
});

const GOOGLE =
  "https://accounts.google.com/o/oauth2/v2/auth?state=abc&redirect_uri=" +
  encodeURIComponent("https://one.example/one/profile/google/oauth/return");

function makeDesktopWithAccount() {
  const desktop = makeDesktop();
  addAccount(desktop);
  return desktop;
}

function openPopup(returns) {
  const popup = new Popup();
  const page = { owner: popup, executeJavaScript: async () => {} };
  assert.equal(returns.leave(page, GOOGLE), true);
  return { popup, page };
}
