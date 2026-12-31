// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { app, BrowserWindow, session } from "electron";
import type { Session, WebContents } from "electron";

import type { BankConnection } from "../../../../lib/desktop/bank";
import type { Desktop } from "../desktop";
import {
  isBankReturn,
  isLinkToken,
  LINK_PAGE,
  linkPage,
  linkPageAddress,
  readResult,
} from "./link-page";

const SAFE = { sandbox: true, contextIsolation: true, nodeIntegration: false };

/**
 * Plaid and the bank's own pages run in a window of their own, with nothing of One in it: no vault,
 * no calls to the app, and a session that is gone afterwards.
 */
export function addBank(desktop: Desktop) {
  let stop: (() => void) | undefined;

  desktop.answer("bank:connect", (token) => {
    if (!isLinkToken(token)) throw new Error("This is not a Plaid link token.");
    stop?.();
    return new Promise<BankConnection>((resolve) => {
      const window = new BrowserWindow({
        parent: desktop.window ?? undefined,
        title: "Connect your bank",
        width: 480,
        height: 760,
        webPreferences: { ...SAFE, session: bankSession() },
      });
      const page = desktop.window?.webContents;
      const end = (result: BankConnection) => {
        page?.off("did-navigate", close);
        stop = undefined;
        resolve(result);
        if (!window.isDestroyed()) window.destroy();
      };
      const close = () => end({ exit: true, metadata: {} });
      stop = close;
      page?.once("did-navigate", close);
      window.once("closed", close);
      window.webContents.on("render-process-gone", close);
      stayWithBank(window, token, end);
      void window.loadURL(linkPageAddress(token)).catch(() => {});
    });
  });
}

function bankSession(): Session {
  const own = session.fromPartition(`bank-${Date.now()}`);
  own.protocol.handle(new URL(LINK_PAGE).protocol.slice(0, -1), ({ url }) =>
    url.startsWith(LINK_PAGE) ? linkPage() : new Response(null, { status: 404 }),
  );
  own.setPermissionCheckHandler(() => false);
  own.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  own.on("will-download", (event) => event.preventDefault());
  // Some banks turn away browsers they don't know. This is the Chromium that it is.
  own.setUserAgent(
    own
      .getUserAgent()
      .replace(/ Electron\/\S+/, "")
      .replace(` ${app.getName().replaceAll(" ", "")}/${app.getVersion()}`, ""),
  );
  return own;
}

function stayWithBank(window: BrowserWindow, token: string, end: (result: BankConnection) => void) {
  const contents: WebContents = window.webContents;
  const go = (event: { url: string; isMainFrame: boolean; preventDefault(): void }) => {
    if (!event.isMainFrame) return;
    const result = event.url.startsWith(LINK_PAGE) && readResult(event.url);
    if (!result && event.url.startsWith("https:") && !isBankReturn(event.url)) return;
    event.preventDefault();
    if (result) end(result);
    else if (isBankReturn(event.url)) void contents.loadURL(linkPageAddress(token, event.url));
  };
  contents.on("will-frame-navigate", go);
  contents.on("will-redirect", go);
  // There is no address bar, so the title says whose page this is.
  window.on("page-title-updated", (event) => event.preventDefault());
  contents.on("did-navigate", (_event, url) =>
    window.setTitle(url.startsWith(LINK_PAGE) ? "Connect your bank" : new URL(url).host),
  );
  contents.setWindowOpenHandler(({ url }) =>
    url.startsWith("https:") || url === "about:blank"
      ? {
          action: "allow",
          overrideBrowserWindowOptions: { width: 520, height: 760, webPreferences: SAFE },
        }
      : { action: "deny" },
  );
  contents.on("did-create-window", (popup) => stayWithBank(popup, token, end));
}
