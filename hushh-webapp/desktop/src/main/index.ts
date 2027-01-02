// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { app, BrowserWindow, Menu, nativeImage, nativeTheme, session, Tray } from "electron";
import type { Session } from "electron";
import path from "node:path";
import { setTimeout } from "node:timers/promises";

import { addAccount } from "./account/account";
import { addReturns } from "./account/returns";
import { answerApi, limitRequests } from "./account/cloud";
import { addAgent } from "./agent";
import { addBank } from "./bank";
import { addContextMenu } from "./context-menu";
import { Desktop } from "./desktop";
import { addLocation } from "./location";
import { addModels } from "./models";
import { addNotifications } from "./notifications";
import { registerPageScheme, servePages } from "./pages";
import { limitPermissions } from "./permissions";
import { addProfile } from "./profile/profile";
import { releaseMenu } from "./release/menu";
import { addUpdates } from "./release/updates";
import { buildHardenedWebPreferences, DEFAULT_LOCAL_APP_ORIGIN } from "./security-policy.mjs";
import { addKeyring } from "./vault/keyring";
import { addVoice } from "./voice";
import { lastPlace, measureShift, rememberPlace } from "./window-place";
import { keepOnOne, recover } from "./window-rules";

const MAC = process.platform === "darwin";
/** Many Linux desktops have no tray, so a hidden window could not be found again. */
const HIDES_ON_CLOSE = process.platform !== "linux";
const STOP_LIMIT_MS = 10_000;
const root = app.getAppPath();
const packaged = (inApp: string, inRepo: string) =>
  path.join(root, app.isPackaged ? inApp : inRepo);
const pages = packaged("pages", "../out");
const icon = packaged("play-store-icon-512.png", "../assets/android/play-store-icon-512.png");

const desktop = new Desktop();
const account = addAccount(desktop);
const returns = addReturns(desktop);
let notifications: ReturnType<typeof addNotifications>;
let tray: Tray; // A tray that is garbage collected disappears.
let vault: ReturnType<typeof addAgent>;
let updates: ReturnType<typeof addUpdates> = null;
let quitting = false;

app.enableSandbox();
// Without it, Linux has no voices for reading aloud.
if (process.platform === "linux") app.commandLine.appendSwitch("enable-speech-dispatcher");
registerPageScheme();
app.on("web-contents-created", (_event, contents) => {
  // A bank's window has a session and rules of its own.
  if (contents.session === session.defaultSession) keepOnOne(contents, returns.leave);
  addContextMenu(contents);
});

if (app.requestSingleInstanceLock()) start();
else app.quit();

function start() {
  app.on("second-instance", () => desktop.show());
  app.on("activate", () => desktop.show());
  app.on("before-quit", () => (quitting = true));
  app.on("will-quit", (event) => {
    if (updates?.ready) {
      event.preventDefault();
      void finishUpdate();
    } else desktop.quit();
  });
  app.on("window-all-closed", () => app.quit());

  void app.whenReady().then(() => {
    addLocation(desktop, limitPermissions(desktop, session.defaultSession));
    if (process.platform !== "darwin") turnOffSpelling(session.defaultSession);
    limitRequests(session.defaultSession, account);
    servePages(pages, (request) => answerApi(account, request));
    addParts();
    openWindow();
    updates = addUpdates(desktop);
    addMenus();
  });
}

/** The installer replaces the model engine, so the agent and its model servers end first. */
async function finishUpdate() {
  const ended = await Promise.race([vault.lock().then(() => true), setTimeout(STOP_LIMIT_MS, false)]);
  desktop.quit();
  // Left for the next time One quits if something still runs.
  if (ended) updates?.install();
  app.exit();
}

/** Chromium fetches its dictionary from Google, even with spelling off in the window. The Mac has its own. */
function turnOffSpelling(pages: Session) {
  pages.setSpellCheckerLanguages([]);
  pages.setSpellCheckerEnabled(false);
}

/** Each part of the app plugs into `desktop`, one line each. */
function addParts() {
  addKeyring(desktop);
  addBank(desktop);
  vault = addAgent(desktop, addModels(desktop), addVoice(desktop));
  addProfile(desktop, vault);
  notifications = addNotifications(desktop, account, icon);
}

function openWindow() {
  const { maximized, ...place } = lastPlace();
  const window = new BrowserWindow({
    title: "One",
    icon,
    width: 1200,
    height: 820,
    ...place,
    minWidth: 380,
    minHeight: 560,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#0e0e10" : "#f2f2f7",
    webPreferences: buildHardenedWebPreferences(path.join(root, "out/preload.cjs")),
  });
  measureShift(window, place);
  if (maximized) window.maximize();
  desktop.window = window;
  recover(window);
  notifications.watch(window);
  window.on("page-title-updated", (event) => event.preventDefault());
  window.on("close", (event) => {
    rememberPlace(window);
    if (quitting || !HIDES_ON_CLOSE) return;
    event.preventDefault();
    window.hide();
  });
  void window.loadURL(`${DEFAULT_LOCAL_APP_ORIGIN}/`);
}

function addMenus() {
  tray = new Tray(nativeImage.createFromPath(icon).resize({ width: MAC ? 18 : 24 }));
  tray.setToolTip("One");
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Open One", click: () => desktop.show() },
      { type: "separator" },
      { label: "Quit One", click: () => app.quit() },
    ]),
  );
  if (!MAC) tray.on("click", () => desktop.show());

  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(MAC ? [{ role: "appMenu" as const }] : []),
      {
        label: "File",
        submenu: [
          {
            label: "Print",
            accelerator: "CmdOrCtrl+P",
            click: () => BrowserWindow.getFocusedWindow()?.webContents.print(),
          },
          { role: MAC ? ("close" as const) : ("quit" as const) },
        ],
      },
      { role: "editMenu" as const },
      {
        label: "View",
        submenu: [
          { role: "reload" as const },
          { role: "resetZoom" as const },
          { role: "zoomIn" as const },
          { role: "zoomOut" as const },
          { role: "togglefullscreen" as const },
          ...(app.isPackaged ? [] : [{ role: "toggleDevTools" as const }]),
        ],
      },
      { role: "windowMenu" as const },
      releaseMenu(desktop, updates?.checkNow),
    ]),
  );
}
