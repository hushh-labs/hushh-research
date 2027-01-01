// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { RelayTrayAvailability } from "../../../../lib/desktop/relay";

const SETTINGS_FILE = "relay-settings.json";
const AUTOSTART_DESKTOP_FILE = "ai.hussh.one.desktop.desktop";
const STATUS_NOTIFIER_WATCHER = "org.kde.StatusNotifierWatcher";
const DBUS_PROBE_TIMEOUT_MS = 1_500;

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

export type DbusProbeRunner = (
  command: string,
  args: string[],
  timeoutMs: number,
) => Promise<string>;

function defaultDbusProbeRunner(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: timeoutMs }, (error, stdout) => {
      if (error) reject(error);
      else resolve(String(stdout ?? ""));
    });
  });
}

/**
 * Verifies org.kde.StatusNotifierWatcher has a live D-Bus owner on Linux.
 * Fails closed to false on error, missing dbus-send, or timeout.
 */
export async function probeLinuxStatusNotifierWatcher(options?: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  run?: DbusProbeRunner;
}): Promise<boolean> {
  const platform = options?.platform ?? process.platform;
  if (platform !== "linux") return true;
  const env = options?.env ?? process.env;
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return false;
  const run = options?.run ?? defaultDbusProbeRunner;
  const timeoutMs = options?.timeoutMs ?? DBUS_PROBE_TIMEOUT_MS;
  try {
    const out = await run(
      "dbus-send",
      [
        "--session",
        "--print-reply=literal",
        "--dest=org.freedesktop.DBus",
        "/org/freedesktop/DBus",
        "org.freedesktop.DBus.NameHasOwner",
        `string:${STATUS_NOTIFIER_WATCHER}`,
      ],
      timeoutMs,
    );
    return /\bboolean\s+true\b/.test(out);
  } catch {
    return false;
  }
}

export function detectTrayAvailability(options: {
  platform: NodeJS.Platform;
  trayCreated: boolean;
  env?: NodeJS.ProcessEnv;
  hasStatusNotifierWatcher?: boolean;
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
    if (options.hasStatusNotifierWatcher !== true) {
      return {
        supported: false,
        reason: "System tray service is unavailable on this desktop. Closing One will stop phone answers.",
      };
    }
  }
  return { supported: true, reason: null };
}

export interface OpenAtLoginOptions {
  platform: NodeJS.Platform;
  executablePath: string;
  env?: NodeJS.ProcessEnv;
  setLoginItemSettings?: (settings: { openAtLogin: boolean }) => void;
  configHomeDir?: string;
}

export function resolveLinuxAutostartExecutable(
  executablePath: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const appImage = typeof env.APPIMAGE === "string" ? env.APPIMAGE.trim() : "";
  return appImage || executablePath;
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
  const execPath = resolveLinuxAutostartExecutable(options.executablePath, options.env);
  if (!execPath || !execPath.trim()) {
    throw new Error("Executable path is required to enable open at login on Linux.");
  }
  mkdirSync(path.dirname(desktopFile), { recursive: true, mode: 0o700 });
  const contents = [
    "[Desktop Entry]",
    "Type=Application",
    "Name=One",
    `Exec=${escapeDesktopExecArg(execPath)}`,
    "Terminal=false",
    "X-GNOME-Autostart-enabled=true",
    "",
  ].join("\n");
  writeFileSync(desktopFile, contents, { mode: 0o600 });
}
