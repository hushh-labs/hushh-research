// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { shell } from "electron";

import type { LocationAccess } from "../../../../lib/desktop/location";
import type { Desktop } from "../desktop";
import type { Permissions } from "../permissions";
import { macAnswer } from "./mac-location";

const SETTINGS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "x-apple.systempreferences:com.apple.preference.security?Privacy_LocationServices",
  win32: "ms-settings:privacy-location",
};

/** Chromium finds this computer through the system on a Mac and on Windows. On Linux it can't. */
export function addLocation(desktop: Desktop, permissions: Permissions) {
  const access = (): LocationAccess => {
    const settings = SETTINGS[process.platform];
    if (!settings) return "unavailable";
    const system = macAnswer();
    if (permissions.answer("geolocation") === false || system === false) return "denied";
    return permissions.answer("geolocation") && system ? "granted" : "prompt";
  };

  desktop.answer("location:access", async () => access());
  desktop.answer("location:change", async () => {
    if (access() === "unavailable") return "unavailable";
    if (permissions.answer("geolocation") === false) await permissions.askAgain("geolocation");
    else await shell.openExternal(SETTINGS[process.platform]!);
    return access();
  });
}
