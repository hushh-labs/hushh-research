// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { RelayTrayAvailability } from "../../../../lib/desktop/relay";

const SETTINGS_FILE = "relay-settings.json";
const AUTOSTART_DESKTOP_FILE = "ai.hussh.one.desktop.desktop";

export interface RelaySettings {
  enabled: boolean;
  openAtLogin: boolean;
  openAtLoginOffered: boolean;
}

export const DEFAULT_RELAY_SETTINGS: Readonly<RelaySettings> = Object.freeze({
  enabled: false,
  openAtLogin: false,
  openAtLoginOffered: false,
});

export class RelaySettingsStore {
  private readonly filePath: string;
  private value: RelaySettings;

  constructor(userDataDir: string) {
    this.filePath = path.join(userDataDir, SETTINGS_FILE);
    this.value = this.load();
  }

  get current(): RelaySettings {
    return { ...this.value };
  }

  update(patch: Partial<RelaySettings>): RelaySettings {
    const next: RelaySettings = {
      enabled: patch.enabled === undefined ? this.value.enabled : patch.enabled === true,
      openAtLogin:
        patch.openAtLogin === undefined ? this.value.openAtLogin : patch.openAtLogin === true,
      openAtLoginOffered:
        patch.openAtLoginOffered === undefined
          ? this.value.openAtLoginOffered
          : patch.openAtLoginOffered === true,
    };
    mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    writeFileSync(`${this.filePath}.new`, JSON.stringify(next), { mode: 0o600 });
    renameSync(`${this.filePath}.new`, this.filePath);
    this.value = next;
    return this.current;
  }

  private load(): RelaySettings {
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<RelaySettings>;
      return {
        enabled: parsed.enabled === true,
        openAtLogin: parsed.openAtLogin === true,
        openAtLoginOffered: parsed.openAtLoginOffered === true,
      };
    } catch {
      return { ...DEFAULT_RELAY_SETTINGS };
    }
  }
}

export interface ClosePolicyInput {
  platform: NodeJS.Platform;
  relayEnabled: boolean;
  trayAvailable: boolean;
}

/**
 * Mac and Windows always hide to keep the app ready. Linux quits unless phone
 * answering is enabled AND a tray is available to reopen or stop One.
 */
export function shouldHideOnClose({ platform, relayEnabled, trayAvailable }: ClosePolicyInput) {
  if (platform !== "linux") return true;
  return relayEnabled && trayAvailable;
}

export function detectTrayAvailability(options: {
  platform: NodeJS.Platform;
  trayCreated: boolean;
  env?: NodeJS.ProcessEnv;
}): RelayTrayAvailability {
  if (!options.trayCreated) {
    return {
      supported: false,
      reason: "System tray is unavailable on this desktop. Closing One will stop phone answers.",
    };
  }
  if (options.platform === "linux") {
    const env = options.env ?? process.env;
    if (!env.DISPLAY && !env.WAYLAND_DISPLAY) {
      return {
        supported: false,
        reason: "No display session is active for a system tray icon.",
      };
    }
  }
  return { supported: true, reason: null };
}

export interface OpenAtLoginOptions {
  platform: NodeJS.Platform;
  executablePath: string;
  setLoginItemSettings?: (settings: { openAtLogin: boolean }) => void;
  configHomeDir?: string;
}

function escapeDesktopExecArg(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("`", "\\`").replaceAll("$", "\\$")}"`;
}

export function linuxAutostartPath(configHomeDir?: string): string {
  const base =
    configHomeDir ||
    process.env.XDG_CONFIG_HOME ||
    path.join(os.homedir(), ".config");
  return path.join(base, "autostart", AUTOSTART_DESKTOP_FILE);
}

export function applyOpenAtLogin(enabled: boolean, options: OpenAtLoginOptions): void {
  if (options.platform !== "linux") {
    options.setLoginItemSettings?.({ openAtLogin: enabled });
    return;
  }
  const desktopFile = linuxAutostartPath(options.configHomeDir);
  if (!enabled) {
    rmSync(desktopFile, { force: true });
    return;
  }
  if (!options.executablePath || !options.executablePath.trim()) {
    throw new Error("Executable path is required to enable open at login on Linux.");
  }
  mkdirSync(path.dirname(desktopFile), { recursive: true, mode: 0o700 });
  const contents = [
    "[Desktop Entry]",
    "Type=Application",
    "Name=One",
    `Exec=${escapeDesktopExecArg(options.executablePath)}`,
    "Terminal=false",
    "X-GNOME-Autostart-enabled=true",
    "",
  ].join("\n");
  writeFileSync(desktopFile, contents, { mode: 0o600 });
}
