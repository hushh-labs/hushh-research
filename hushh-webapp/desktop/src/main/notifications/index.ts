// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { app, net, powerMonitor, safeStorage } from "electron";
import type { BrowserWindow } from "electron";
import path from "node:path";

import type { DesktopChatRead } from "../../../../lib/desktop/notifications";
import type { Account } from "../account/account";
import type { Desktop } from "../desktop";
import { keepsSecrets } from "../vault/keyring";
import { Banners } from "./banners";
import { Identity } from "./identity";
import { Inbox } from "./inbox";
import type { InboxItem } from "./inbox";
import { PageQuestions } from "./page-questions";
import { Ring } from "./ring";

const CALLS = new Set(["incoming_call", "call_ended"]);
const LOCAL = new Set(["localhost", "127.0.0.1"]);

const isText = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 256;
const userOf = (input: unknown) => (input as { userId?: unknown } | null)?.userId;

/** The signal is public and carries no content, so it can be on another site, but not in the clear. */
function allowsSignal(address: string) {
  if (!URL.canParse(address)) return false;
  const { protocol, hostname } = new URL(address);
  if (protocol === "https:") return true;
  return LOCAL.has(new URL(ONE_SITE).hostname) && LOCAL.has(hostname);
}

/** One's notifications and calls, also while the window is hidden. */
export function addNotifications(desktop: Desktop, account: Account, icon: string) {
  const identity = new Identity(path.join(app.getPath("userData"), "notifications"), {
    available: keepsSecrets,
    seal: (text) => safeStorage.encryptString(text),
    open: (sealed) => safeStorage.decryptString(sealed),
  });
  const page = new PageQuestions(desktop);
  const banners = new Banners(desktop, identity, page, icon);
  const ring = new Ring(desktop, icon, (call, keep) => page.ask("call", call, keep));
  const inbox = new Inbox({
    address: `${ONE_SITE}/api/notifications/desktop/inbox`,
    request: (address, init) => net.fetch(address as string, init),
    allowsSignal,
    onItems: async (items) => {
      items.filter(({ data }) => CALLS.has(data.type!)).forEach(call);
      const rest = items.filter(({ data }) => !CALLS.has(data.type!));
      await Promise.all(rest.map((item) => banners.present(item)));
    },
    onRefused: () => setReading(false),
  });

  function call({ title, data, seconds_left: seconds }: InboxItem) {
    const callId = data.call_id!;
    if (data.type === "call_ended") ring.end(callId);
    else if (identity.belongsTo(data.user_id) && seconds)
      void ring.start({ callId, name: title || "Someone", seconds });
  }

  function setReading(on: boolean) {
    identity.setStarted(on);
    if (on && identity.current) inbox.start(identity.current.credential);
    else inbox.stop();
    letPageRest();
  }
  /** A signed-in page that can't be told about calls stays awake to look for them. */
  function letPageRest() {
    const { window } = desktop;
    if (!window || window.isDestroyed()) return;
    window.webContents.setBackgroundThrottling(
      !account.userId || Boolean(identity.current?.started),
    );
  }
  function forget() {
    setReading(false);
    identity.clear();
    ring.close();
    page.forget();
    banners.forget();
  }

  desktop.answer("notifications:prepare", async (input) => {
    const { userId, deviceId } = Object(input);
    if (!isText(userId) || !isText(deviceId)) throw new Error("Unknown account");
    if (identity.current && !identity.belongsTo(userId)) forget();
    return identity.prepare(userId, deviceId);
  });
  desktop.answer("notifications:start", async (input) => {
    if (identity.belongsTo(userOf(input))) setReading(true);
  });
  desktop.answer("notifications:clear", async (input) => {
    if (identity.belongsTo(userOf(input))) forget();
  });
  desktop.answer("notifications:read", async (input) => {
    const read = input as DesktopChatRead | null;
    if (isText(read?.threadId) && read.keyId === identity.current?.keyId) banners.read(read);
  });

  account.onChange((userId) => {
    if (userId && identity.current && !identity.belongsTo(userId)) forget();
    letPageRest();
  });
  if (identity.load()?.started) setReading(true);
  powerMonitor.on("resume", () => inbox.wake());
  powerMonitor.on("unlock-screen", () => inbox.wake());
  desktop.onQuit(() => inbox.stop());

  return {
    watch(window: BrowserWindow) {
      page.watch(window.webContents);
      ring.watch(window);
      window.webContents.on("dom-ready", letPageRest);
    },
  };
}
