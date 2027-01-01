// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** Opens and closes the real app. Tests reach it over its debugging port, so an installed build works too. */

import { chromium } from "@playwright/test";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout } from "node:timers/promises";

import { run } from "./run";

const OPEN_LIMIT = 60_000;
const CLOSE_LIMIT = 10_000;
const stateFile = path.join(run.folder, "app.json");
const portFile = path.join(run.profile, "DevToolsActivePort");

interface OpenedApp {
  pid: number;
  port: number;
  /** The moment the app was started, in milliseconds since 1970. */
  openedAt: number;
}

export const openedApp = () => JSON.parse(readFileSync(stateFile, "utf8")) as OpenedApp;

const SWITCHES = [
  `--user-data-dir=${run.profile}`,
  "--remote-debugging-port=0",
  // The page draws at full speed even behind another window, so timings can be compared.
  "--disable-renderer-backgrounding",
  "--disable-backgrounding-occluded-windows",
  // Never asks for the person's own keychain.
  "--use-mock-keychain",
  "--password-store=basic",
];

/** The app refuses to run as root, which is what a cloud container uses. */
const asUser = process.getuid?.() === 0 ? { uid: 65534, gid: 65534 } : {};

export async function openApp() {
  rmSync(portFile, { force: true });
  const log = openSync(path.join(run.folder, "app.log"), "a");
  const openedAt = Date.now();
  const netLog = `--log-net-log=${path.join(run.profile, `net-${openedAt}.json`)}`;
  const app = spawn(run.command, [...run.args, ...SWITCHES, netLog], {
    ...asUser,
    cwd: run.profile,
    env: { ...process.env, ...("uid" in asUser && { HOME: run.profile }) },
    stdio: ["ignore", log, log],
  });
  app.unref();
  let port = 0;
  while (!port) {
    if (app.exitCode !== null || Date.now() - openedAt > OPEN_LIMIT)
      throw new Error(`One didn't open. See ${path.join(run.folder, "app.log")}`);
    await setTimeout(20);
    if (existsSync(portFile)) port = Number(readFileSync(portFile, "utf8").split("\n")[0]);
  }
  writeFileSync(stateFile, JSON.stringify({ pid: app.pid, port, openedAt }));
}

/** Windows looks for a proxy on the local network by itself. It never leaves that network. */
const isProxySearch = (address: string) => process.platform === "win32" && address === "http://wpad/wpad.dat";

/** Every address the whole app asked for, in all its processes. The tests' own page watch sees only the page. */
export function askedFor() {
  const logs = readdirSync(run.profile).filter((file) => /^net-.*\.json$/.test(file));
  const found = logs.flatMap((file) => readFileSync(path.join(run.profile, file), "utf8").match(/https?:\/\/[^"\s\\]+/g) ?? []);
  return [...new Set(found)].filter(
    (address) => !["127.0.0.1", "localhost"].includes(new URL(address).hostname) && !isProxySearch(address),
  );
}

export async function connect() {
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${openedApp().port}`);
  const [context] = browser.contexts();
  const page = context.pages()[0] ?? (await context.waitForEvent("page"));
  return { browser, page };
}

const isOpen = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Quits like the menu does. Only an app that doesn't answer is ended by force. */
export async function closeApp() {
  if (!existsSync(stateFile)) return;
  const { pid } = openedApp();
  try {
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${openedApp().port}`);
    const session = await browser.newBrowserCDPSession();
    await session.send("Browser.close").catch(() => {});
  } catch {
    // It has already ended.
  }
  for (let waited = 0; isOpen(pid) && waited < CLOSE_LIMIT; waited += 50) await setTimeout(50);
  if (isOpen(pid)) {
    console.error("One didn't quit by itself, so the test ended it.");
    if (process.platform === "win32") execFileSync("taskkill", ["/pid", String(pid), "/t", "/f"]);
    else process.kill(pid, "SIGKILL");
  }
  rmSync(stateFile, { force: true });
}
