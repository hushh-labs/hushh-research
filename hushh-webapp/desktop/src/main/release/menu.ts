// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { app, dialog, shell } from "electron";
import { mkdtemp, rmdir } from "node:fs/promises";
import path from "node:path";
import { text } from "node:stream/consumers";
import { bounded, checkRelease, saveInstaller } from "./update";
import type { Desktop } from "../desktop";

declare const UPDATE_KEY: string;

/** Only an explicit menu action contacts the release host. No account cookies or identifiers. */
export function releaseMenu(desktop: Desktop) {
  const stop = new AbortController();
  desktop.onQuit(() => stop.abort());
  const stats = { crashes: 0, checks: 0, failures: 0, downloads: 0 };
  let launch = 0;
  let busy = false;
  desktop.window?.webContents.once("did-finish-load", () => {
    launch = Math.round(performance.now());
  });
  desktop.window?.webContents.on("render-process-gone", (_, details) => {
    if (details.reason !== "clean-exit") stats.crashes++;
  });

  const request = (file: string, timeout: number) =>
    fetch(`${ONE_SITE}/desktop/releases/${file}`, {
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(timeout)]),
    });

  async function check() {
    if (busy) return;
    busy = true;
    stats.checks++;
    try {
      const feed = await request(`${process.platform}-${process.arch}.json`, 15_000);
      const release = await checkRelease(
        await text(bounded(feed, 16_384)),
        UPDATE_KEY,
        app.getVersion(),
        path.join(app.getPath("userData"), "update-floor"),
      );
      if (!release) return await dialog.showMessageBox({ message: "One is up to date." });
      const { response } = await dialog.showMessageBox({
        message: `One ${release.version} is available.`,
        detail: "One will verify the download and show it in your Downloads folder. Open it to install.",
        buttons: ["Download", "Later"],
        cancelId: 1,
      });
      if (response !== 0 || stop.signal.aborted) return;
      const directory = await mkdtemp(path.join(app.getPath("downloads"), "One-"));
      const file = path.join(directory, release.file);
      try {
        await saveInstaller(await request(release.file, 600_000), release, file);
      } catch (error) {
        await rmdir(directory);
        throw error;
      }
      stats.downloads++;
      shell.showItemInFolder(file);
    } catch {
      if (!stop.signal.aborted) {
        stats.failures++;
        await dialog.showMessageBox({ message: "One could not get a verified update. Try again later." });
      }
    } finally {
      busy = false;
    }
  }

  return {
    label: "Help",
    submenu: [
      ...(app.isPackaged && UPDATE_KEY ? [{ label: "Check for Updates", click: check }] : []),
      {
        label: "App Health",
        click: () => dialog.showMessageBox({
          message: "This session on this computer",
          detail: [
            `Time to first page: ${launch} ms`,
            `Window crashes: ${stats.crashes}`,
            `Update checks: ${stats.checks}`,
            `Failed checks or downloads: ${stats.failures}`,
            `Verified downloads: ${stats.downloads}`,
          ].join("\n"),
        }),
      },
    ],
  };
}
