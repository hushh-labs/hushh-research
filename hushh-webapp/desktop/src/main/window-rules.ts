// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { dialog, shell } from "electron";
import type { BrowserWindow, Session, WebContents } from "electron";

import {
  DEFAULT_LOCAL_APP_ORIGIN,
  isAllowedWindowNavigation,
  isSafeToOpenOutside,
} from "./security-policy.mjs";

const ALLOWED_PERMISSIONS = new Set(["clipboard-sanitized-write", "fullscreen"]);
const POPUP = { width: 520, height: 720, autoHideMenuBar: true };
const CRASHES_ALLOWED = 3;
const CRASHES_COUNT_FOR = 60_000;

export const openOutside = (address: string) => {
  if (isSafeToOpenOutside(address)) void shell.openExternal(address);
};

/** One's packaged pages, and files One made itself, such as a preview. */
const isOne = (address: string) =>
  isAllowedWindowNavigation(address) || address.startsWith(`blob:${DEFAULT_LOCAL_APP_ORIGIN}/`);

/**
 * Keeps every window on One's packaged pages. Other sites open in the browser, and `leave` first
 * gets the chance to bring their answer back.
 */
export function keepOnOne(
  contents: WebContents,
  leave: (page: WebContents, address: string) => boolean,
) {
  const stay = (event: { url: string; isMainFrame: boolean; preventDefault(): void }) => {
    if (isOne(event.url)) return;
    event.preventDefault();
    if (event.isMainFrame && !leave(contents, event.url)) openOutside(event.url);
  };
  contents.on("will-frame-navigate", stay);
  contents.on("will-redirect", stay);
  contents.on("will-attach-webview", (event) => event.preventDefault());
  contents.setWindowOpenHandler(({ url }) => {
    if (isOne(url)) return { action: "allow" };
    // One opens an empty window first, and then sends it to the provider.
    if (url === "about:blank") return { action: "allow", overrideBrowserWindowOptions: POPUP };
    openOutside(url);
    return { action: "deny" };
  });
}

export function limitPermissions(session: Session) {
  session.setPermissionCheckHandler((_contents, permission) => ALLOWED_PERMISSIONS.has(permission));
  session.setPermissionRequestHandler((_contents, permission, answer) =>
    answer(ALLOWED_PERMISSIONS.has(permission)),
  );
}

/** Brings a crashed or frozen window back, and asks once it keeps happening. */
export function recover(window: BrowserWindow) {
  const contents = window.webContents;
  let crashes: number[] = [];
  let question: AbortController | undefined;

  async function ask(message: string, wait: string) {
    if (question) return;
    question = new AbortController();
    const { response } = await dialog.showMessageBox(window, {
      type: "question",
      message,
      detail: "Reloading locks your vault.",
      buttons: ["Reload", wait],
      cancelId: 1,
      signal: question.signal,
    });
    question = undefined;
    if (response !== 0 || window.isDestroyed()) return;
    crashes = [];
    if (contents.isCrashed()) contents.reload();
    else contents.forcefullyCrashRenderer();
  }

  contents.on("render-process-gone", (_event, { reason }) => {
    if (reason === "clean-exit" || window.isDestroyed()) return;
    const now = Date.now();
    crashes = [...crashes.filter((at) => now - at < CRASHES_COUNT_FOR), now];
    if (crashes.length <= CRASHES_ALLOWED) contents.reload();
    else void ask("One keeps stopping", "Not now");
  });
  contents.on("unresponsive", () => void ask("One isn't answering", "Wait"));
  contents.on("responsive", () => question?.abort());
}
