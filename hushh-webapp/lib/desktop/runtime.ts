// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import type { DesktopAccountBridge } from "./account";
import type { LocalModelsBridge } from "./models";
import type { LocalAgentBridge } from "./agent";
import type { LocalLibraryBridge } from "./library";
import type { LocalVaultBridge } from "./vault";
import type { DesktopBankBridge } from "./bank";
import type { DesktopLocationBridge } from "./location";
import type { DesktopNotifications } from "./notifications";
import type { LocalVoiceBridge } from "./voice";

export const DESKTOP_BRIDGE_VERSION = 1 as const;

export type DesktopPlatform = "macos" | "windows" | "linux";
export type DesktopExecutionTarget = "local" | "cloud" | "hybrid";

export interface DesktopLocalPrincipalState {
  mode: "local_only" | "cloud_linked";
  localProfileId: string | null;
  vaultUnlocked: boolean;
  cloudPlacement: "unknown" | "none" | "private_sandbox" | "owner_byoc";
}

export interface DesktopKeyringStatus {
  backend: string;
  secureAvailable: boolean;
  ephemeralSessionOnly: boolean;
}

/** Whether an update arrived and passed every check, and how long that took. */
export interface DesktopUpdateResult {
  result: "success" | "error";
  ms: number;
}

export interface DesktopBridge {
  readonly bridgeVersion: typeof DESKTOP_BRIDGE_VERSION;
  readonly platform: DesktopPlatform;
  readonly appVersion: string;
  readonly account: DesktopAccountBridge;
  /** Missing when this build has no model engine. */
  readonly models?: LocalModelsBridge;
  getExecutionTarget(): Promise<DesktopExecutionTarget>;
  setExecutionTarget(target: DesktopExecutionTarget): Promise<DesktopExecutionTarget>;
  getLocalPrincipalState(): Promise<DesktopLocalPrincipalState>;
  /** Makes the local profile, or returns the one this computer already has. */
  startLocal(): Promise<DesktopLocalPrincipalState>;
  getKeyringStatus(): Promise<DesktopKeyringStatus>;
  openExternalAuth(authorizeUrl: string): Promise<void>;
  readonly vault: LocalVaultBridge;
  readonly agent: LocalAgentBridge;
  readonly library: LocalLibraryBridge;
  readonly bank: DesktopBankBridge;
  readonly location: DesktopLocationBridge;
  readonly voice: LocalVoiceBridge;
  readonly notifications: DesktopNotifications;
  onUpdate(listener: (update: DesktopUpdateResult) => void): () => void;
}

declare global {
  interface Window {
    __HUSHH_DESKTOP__?: Partial<DesktopBridge>;
  }
}

const VALID_DESKTOP_PLATFORMS = new Set<DesktopPlatform>(["macos", "windows", "linux"]);

export function getDesktopBridge(): DesktopBridge | null {
  if (typeof window === "undefined") {
    return null;
  }
  const candidate = window.__HUSHH_DESKTOP__;
  if (!candidate || typeof candidate !== "object") {
    return null;
  }
  if (candidate.bridgeVersion !== DESKTOP_BRIDGE_VERSION) {
    return null;
  }
  if (!candidate.platform || !VALID_DESKTOP_PLATFORMS.has(candidate.platform)) {
    return null;
  }
  if (
    typeof candidate.getExecutionTarget !== "function" ||
    typeof candidate.setExecutionTarget !== "function" ||
    typeof candidate.getLocalPrincipalState !== "function" ||
    typeof candidate.getKeyringStatus !== "function" ||
    typeof candidate.openExternalAuth !== "function"
  ) {
    return null;
  }
  return candidate as DesktopBridge;
}

export function isDesktopRuntime(): boolean {
  if (getDesktopBridge() !== null) {
    return true;
  }
  if (typeof window !== "undefined" && window.__HUSHH_DESKTOP__ !== undefined) {
    return true;
  }
  return process.env.NEXT_PUBLIC_DESKTOP_BUILD === "true";
}

/** Whether this build of the desktop app can sign in, which it does in the browser. */
export function canSignIn(): boolean {
  const bridge = typeof window === "undefined" ? undefined : window.__HUSHH_DESKTOP__;
  return Boolean(bridge && "account" in bridge);
}
