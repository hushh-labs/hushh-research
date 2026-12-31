// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { contextBridge, ipcRenderer } from "electron";

import type { DesktopCalls, DesktopEvents } from "../../../lib/desktop/calls";
import type { DesktopPageQuestions } from "../../../lib/desktop/notifications";
import type { DesktopBridge, DesktopPlatform } from "../../../lib/desktop/runtime";

const PLATFORMS: Partial<Record<NodeJS.Platform, DesktopPlatform>> = {
  darwin: "macos",
  win32: "windows",
  linux: "linux",
};

const call =
  <Name extends keyof DesktopCalls>(name: Name) =>
  (...args: Parameters<DesktopCalls[Name]>): Promise<Awaited<ReturnType<DesktopCalls[Name]>>> =>
    ipcRenderer.invoke(name, ...args);

const on =
  <Name extends keyof DesktopEvents>(name: Name) =>
  (listener: (message: DesktopEvents[Name]) => void) => {
    const hear = (_event: unknown, message: DesktopEvents[Name]) => listener(message);
    ipcRenderer.on(name, hear);
    return () => void ipcRenderer.off(name, hear);
  };

/** The app waits for the listener's answer, true once the page has shown the message. */
const answers =
  <Channel extends keyof DesktopPageQuestions>(channel: Channel) =>
  (listener: (message: DesktopPageQuestions[Channel]["message"]) => boolean) => {
    const stop = on(`notifications:${channel}`)(({ id, message }) => {
      let shown = false;
      try {
        shown = listener(message) === true;
      } finally {
        void call("notifications:shown")(id, shown);
      }
    });
    void call("notifications:listen")(channel, true);
    return () => {
      stop();
      void call("notifications:listen")(channel, false);
    };
  };

const bridge: Partial<DesktopBridge> = {
  bridgeVersion: 1,
  platform: PLATFORMS[process.platform],
  getKeyringStatus: call("keyring:status"),
  account: {
    site: ONE_SITE,
    report: call("account:report"),
    signIn: call("account:sign-in"),
    cancel: call("account:cancel"),
    googleCode: call("account:google-code"),
    expectReturn: call("account:expect-return"),
    onReturn: on("account:return"),
    onLock: on("account:lock"),
  },
  models: {
    getStatus: call("models:status"),
    onStatus: on("models:status"),
    download: call("models:download"),
    cancelDownload: call("models:cancel-download"),
    remove: call("models:remove"),
    select: call("models:select"),
  },
  vault: {
    status: call("vault:status"),
    create: call("vault:create"),
    unlock: call("vault:unlock"),
    recover: call("vault:recover"),
    lock: call("vault:lock"),
    onState: on("vault:state"),
  },
  agent: {
    listChats: call("agent:list-chats"),
    openChat: call("agent:open-chat"),
    renameChat: call("agent:rename-chat"),
    deleteChat: call("agent:delete-chat"),
    searchChats: call("agent:search-chats"),
    send: call("agent:send"),
    regenerate: call("agent:regenerate"),
    deleteExchange: call("agent:delete-exchange"),
    rateReply: call("agent:rate-reply"),
    stop: call("agent:stop"),
    cardAction: call("agent:card-action"),
    listFiles: call("agent:list-files"),
    saveFile: call("agent:save-file"),
    listPlans: call("agent:list-plans"),
    setTaskCompleted: call("agent:set-task-completed"),
    removePlan: call("agent:remove-plan"),
    getWebSearch: call("agent:get-web-search"),
    setWebSearch: call("agent:set-web-search"),
    onNotice: on("agent:notice"),
    onMessage: on("agent:message"),
  },
  voice: {
    getStatus: call("voice:status"),
    onStatus: on("voice:status"),
    download: call("voice:download"),
    cancelDownload: call("voice:cancel-download"),
    remove: call("voice:remove"),
    prepare: call("agent:prepare-listening"),
    transcribe: call("agent:transcribe"),
  },
  getLocalPrincipalState: call("profile:state"),
  startLocal: call("profile:start"),
  bank: { connect: call("bank:connect") },
  location: {
    access: call("location:access"),
    change: call("location:change"),
  },
  notifications: {
    prepare: call("notifications:prepare"),
    start: call("notifications:start"),
    clear: call("notifications:clear"),
    clearRead: call("notifications:read"),
    onPush: answers("push"),
    onCall: answers("call"),
  },
};
contextBridge.exposeInMainWorld("__HUSHH_DESKTOP__", Object.freeze(bridge));
