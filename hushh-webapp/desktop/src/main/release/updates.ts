// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { app, autoUpdater, dialog, net, Notification, powerMonitor, shell } from "electron";
import { MacUpdater, NsisUpdater } from "electron-updater";
import { once } from "node:events";
import { mkdtemp, rmdir } from "node:fs/promises";
import path from "node:path";
import { text } from "node:stream/consumers";

import type { Desktop } from "../desktop";
import { bounded, checkRelease, saveInstaller, signedProvider, unchanged } from "./update";
import type { Release } from "./update";

declare const UPDATE_KEY: string;

const FIRST_CHECK_MS = 60_000;
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
const UNPACK_LIMIT_MS = 10 * 60 * 1000;

/**
 * Looks for an update a minute after the start and then every six hours, fetches it in the background,
 * and installs it when the person quits One. No account, cookie or identifier is sent. A build
 * without an update key contacts nobody.
 */
export function addUpdates(desktop: Desktop) {
  if (!app.isPackaged || !UPDATE_KEY) return null;
  const site = `${ONE_SITE}/desktop/releases/`;
  const stop = new AbortController();
  const updater = createUpdater();
  let latest: Release;
  /** Fetched and checked, so it can be installed. */
  let ready: { release: Release; file: string } | null = null;
  let looking: Promise<"current" | "ready" | "available"> | null = null;
  let announced = "";
  let shuttingDown = false;

  function createUpdater() {
    if (process.platform === "linux") return null;
    const updater = process.platform === "win32" ? new NsisUpdater() : new MacUpdater();
    updater.logger = null;
    updater.autoDownload = false;
    // On a Mac this only hands the checked file to the system, which waits for One to end.
    updater.autoInstallOnAppQuit = process.platform === "darwin";
    updater.disableWebInstaller = true;
    const feed = { provider: "custom", updateProvider: signedProvider(site, read) };
    updater.setFeedURL(feed as unknown as Parameters<typeof updater.setFeedURL>[0]);
    return updater;
  }

  const request = (file: string, timeout: number) =>
    net.fetch(site + file, {
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(timeout)]),
    });

  async function read() {
    const feed = await request(`${process.platform}-${process.arch}.json`, 15_000);
    const floor = path.join(app.getPath("userData"), "update-floor");
    latest = await checkRelease(await text(bounded(feed, 16_384)), UPDATE_KEY, app.getVersion(), floor);
    return latest;
  }

  async function look() {
    if (!updater) return (await read()).version === app.getVersion() ? "current" : "available";
    const found = await updater.checkForUpdates();
    if (!found?.isUpdateAvailable) return "current";
    const release = latest;
    if (ready?.release.version === release.version) return "ready";
    ready = null;
    await timed(async () => {
      const [file] = await updater.downloadUpdate();
      if (process.platform === "darwin") {
        // The Mac has the file now. It unpacks it and checks the app's own signature.
        const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(UNPACK_LIMIT_MS)]);
        await once(autoUpdater, "update-downloaded", { signal });
      }
      ready = { release, file };
    });
    return "ready";
  }

  /** Tells One's page how it went, for the health numbers of someone who is signed in. */
  async function timed(fetchUpdate: () => Promise<void>) {
    const start = performance.now();
    const tell = (result: "success" | "error") =>
      desktop.tell("update:done", { result, ms: performance.now() - start });
    try {
      await fetchUpdate();
    } catch (error) {
      if (!stop.signal.aborted) tell("error");
      throw error;
    }
    tell("success");
  }

  const check = () => (looking ??= look().finally(() => (looking = null)));

  async function checkQuietly() {
    // An update that isn't there yet, or no internet: the next check tries again.
    const found = await check().catch(() => null);
    if (found !== "available" || announced === latest.version) return;
    announced = latest.version;
    const notice = new Notification({ title: "One", body: `One ${latest.version} is available.` });
    notice.on("click", checkNow);
    notice.show();
  }

  async function checkNow() {
    try {
      const found = await check();
      if (found === "current") await dialog.showMessageBox({ message: "One is up to date." });
      if (found === "ready")
        await dialog.showMessageBox({
          message: `One ${latest.version} is ready.`,
          detail: "It will be installed when you quit One.",
        });
      if (found === "available") await offer(latest);
    } catch {
      if (!stop.signal.aborted)
        await dialog.showMessageBox({ message: "One could not get a verified update. Try again later." });
    }
  }

  /** Linux asks for a password to install a .deb, so the person opens the checked file. */
  async function offer(release: Release) {
    const { response } = await dialog.showMessageBox({
      message: `One ${release.version} is available.`,
      detail: "One will check the download and show it in your Downloads folder. Open it to install.",
      buttons: ["Download", "Later"],
      cancelId: 1,
    });
    if (response !== 0 || stop.signal.aborted) return;
    const directory = await mkdtemp(path.join(app.getPath("downloads"), "One-"));
    const file = path.join(directory, release.file);
    try {
      await timed(async () => saveInstaller(await request(release.file, 600_000), release, file));
    } catch (error) {
      await rmdir(directory);
      throw error;
    }
    shell.showItemInFolder(file);
  }

  const first = setTimeout(checkQuietly, FIRST_CHECK_MS);
  const next = setInterval(checkQuietly, CHECK_EVERY_MS);
  desktop.onQuit(() => {
    stop.abort();
    clearTimeout(first);
    clearInterval(next);
  });
  // An installer that starts while the computer shuts down would be cut off.
  powerMonitor.on("shutdown", () => (shuttingDown = true));
  desktop.window?.on("session-end", () => (shuttingDown = true));

  return {
    checkNow,
    get ready() {
      return ready !== null && !shuttingDown;
    },
    /** Once nothing of One runs any more. A Mac does it by itself when the app has ended. */
    install() {
      if (ready && updater instanceof NsisUpdater && unchanged(ready.file, ready.release))
        updater.install(true, false);
    },
  };
}
