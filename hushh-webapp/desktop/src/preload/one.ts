// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { contextBridge, ipcRenderer } from "electron";

import type { DesktopCalls, DesktopEvents } from "../../../lib/desktop/calls";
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

const bridge: Partial<DesktopBridge> = {
  bridgeVersion: 1,
  platform: PLATFORMS[process.platform],
  getKeyringStatus: call("keyring:status"),
  models: {
    getStatus: call("models:status"),
    onStatus: on("models:status"),
    download: call("models:download"),
    cancelDownload: call("models:cancel-download"),
    remove: call("models:remove"),
    select: call("models:select"),
  },
};
contextBridge.exposeInMainWorld("__HUSHH_DESKTOP__", Object.freeze(bridge));
