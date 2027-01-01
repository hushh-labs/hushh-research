// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { app, BrowserWindow, Menu, nativeImage, nativeTheme, session, Tray } from "electron";
import type { Session } from "electron";
import path from "node:path";

import { addAccount } from "./account/account";
import { addReturns } from "./account/returns";
import { answerApi, limitRequests } from "./account/cloud";
import { addAgent } from "./agent";
import { addBank } from "./bank";
import { addContextMenu } from "./context-menu";
import { Desktop } from "./desktop";
import { addLocation } from "./location";
import { addModelHost, addModels } from "./models";
import { addNotifications } from "./notifications";
import { registerPageScheme, servePages } from "./pages";
import { limitPermissions } from "./permissions";
import { addProfile } from "./profile/profile";
import {
  addRelay,
  detectTrayAvailability,
  probeLinuxStatusNotifierWatcher,
  shouldHideOnClose,
} from "./relay";
import type { RelayController } from "./relay";
import { RELAY_SETTING_LABEL, type RelayConnectionState, type RelayTrayAvailability } from "../../../lib/desktop/relay";
import { buildHardenedWebPreferences, DEFAULT_LOCAL_APP_ORIGIN } from "./security-policy.mjs";
import { addKeyring } from "./vault/keyring";
import { addVoice } from "./voice";
import { lastPlace, measureShift, rememberPlace } from "./window-place";
import { keepOnOne, recover } from "./window-rules";

const MAC = process.platform === "darwin";
const root = app.getAppPath();
const packaged = (inApp: string, inRepo: string) =>
  path.join(root, app.isPackaged ? inApp : inRepo);
const pages = packaged("pages", "../out");
const icon = packaged("play-store-icon-512.png", "../assets/android/play-store-icon-512.png");

const desktop = new Desktop();
const account = addAccount(desktop);
const returns = addReturns(desktop);
let relay: RelayController | null = null;
let tray: Tray | null = null; // A tray that is garbage collected disappears.
let trayAvailability: RelayTrayAvailability = { supported: false, reason: null };
let notifications: ReturnType<typeof addNotifications>;
let quitting = false;
let quitFinished = false;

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
  app.on("before-quit", (event) => {
    quitting = true;
    if (quitFinished) return;
    event.preventDefault();
    void desktop.quitAsync().finally(() => {
      quitFinished = true;
      app.quit();
    });
  });
  app.on("window-all-closed", () => app.quit());

  void app.whenReady().then(() => {
    addLocation(desktop, limitPermissions(desktop, session.defaultSession));
    if (process.platform !== "darwin") turnOffSpelling(session.defaultSession);
    limitRequests(session.defaultSession, account);
    servePages(pages, (request) => answerApi(account, request));
    addParts();
    addMenus();
    openWindow();
  });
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
  const models = addModels(desktop);
  const modelHost = addModelHost(desktop, models);
  const vault = addAgent(desktop, modelHost, addVoice(desktop));
  relay = addRelay({
    desktop,
    models,
    modelHost,
    vault,
    getTrayAvailability: () => trayAvailability,
    onStatus: () => updateTrayMenu(),
  });
  addProfile(desktop, vault);
  notifications = addNotifications(desktop, account, icon);
}

const RELAY_LABELS: Record<RelayConnectionState, string> = {
  disabled: "Phone AI: Off",
  unpaired: "Phone AI: Not paired",
  connecting: "Phone AI: Connecting",
  connected: "Phone AI: Ready",
  busy: "Phone AI: Answering",
  standby: "Phone AI: Standby",
  offline: "Phone AI: Offline",
  revoked: "Phone AI: Removed",
  error: "Phone AI: Unavailable",
};

function updateTrayMenu() {
  if (!tray) return;
  const status = relay?.status();
  const stateLabel = status ? RELAY_LABELS[status.state] : "Phone AI: Off";
  const isUnpaired = !status?.paired;
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Open One", click: () => desktop.show() },
      { type: "separator" },
      { label: stateLabel, enabled: false },
      {
        label: isUnpaired
          ? account.userId
            ? "Pair this computer for phone AI"
            : "Sign in to enable phone AI"
          : RELAY_SETTING_LABEL,
        type: isUnpaired ? "normal" : "checkbox",
        ...(isUnpaired ? {} : { checked: status?.enabled ?? false }),
        click: (item) => {
          if (isUnpaired) {
            desktop.show();
            desktop.tell("relay:pair-requested", true);
            return;
          }
          void relay?.setEnabled(item.checked);
        },
      },
      { type: "separator" },
      { label: "Quit One", click: () => app.quit() },
    ]),
  );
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
    const phone = relay?.status();
    const hide = shouldHideOnClose({
      platform: process.platform,
      relayEnabled: Boolean(phone?.enabled && phone.paired),
      trayAvailable: trayAvailability.supported,
    });
    if (quitting || !hide) return;
    event.preventDefault();
    window.hide();
  });
  void window.loadURL(`${DEFAULT_LOCAL_APP_ORIGIN}/`);
}

function addMenus() {
  let created = false;
  try {
    tray = new Tray(nativeImage.createFromPath(icon).resize({ width: MAC ? 18 : 24 }));
    tray.setToolTip("One");
    if (!MAC) tray.on("click", () => desktop.show());
    created = true;
  } catch {
    tray = null;
  }
  trayAvailability = detectTrayAvailability({
    platform: process.platform,
    trayCreated: created,
    hasStatusNotifierWatcher: process.platform !== "linux",
  });
  updateTrayMenu();
  if (process.platform === "linux" && created) {
    void probeLinuxStatusNotifierWatcher().then((hasWatcher) => {
      trayAvailability = detectTrayAvailability({
        platform: process.platform,
        trayCreated: created,
        hasStatusNotifierWatcher: hasWatcher,
      });
      updateTrayMenu();
    });
  }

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
    ]),
  );
}
