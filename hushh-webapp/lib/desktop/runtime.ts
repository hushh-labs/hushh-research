// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import type { DesktopAccountBridge } from "./account";
import type { LocalModelsBridge } from "./models";
import type { LocalAgentBridge } from "./agent";
import type { DesktopRelayBridge } from "./relay";
import type { LocalVaultBridge } from "./vault";
import type { DesktopBankBridge } from "./bank";
import type { DesktopLocationBridge } from "./location";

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

export interface DesktopBridge {
  readonly bridgeVersion: typeof DESKTOP_BRIDGE_VERSION;
  readonly platform: DesktopPlatform;
  readonly appVersion: string;
  readonly marketplaceMultiDeviceReady?: boolean;
  readonly account: DesktopAccountBridge;
  /** Missing when this build has no model engine. */
  readonly models?: LocalModelsBridge;
  readonly relay?: DesktopRelayBridge;
  getExecutionTarget(): Promise<DesktopExecutionTarget>;
  setExecutionTarget(target: DesktopExecutionTarget): Promise<DesktopExecutionTarget>;
  getLocalPrincipalState(): Promise<DesktopLocalPrincipalState>;
  /** Makes the local profile, or returns the one this computer already has. */
  startLocal(): Promise<DesktopLocalPrincipalState>;
  getKeyringStatus(): Promise<DesktopKeyringStatus>;
  openExternalAuth(authorizeUrl: string): Promise<void>;
  readonly vault: LocalVaultBridge;
  readonly agent: LocalAgentBridge;
  readonly bank: DesktopBankBridge;
  readonly location: DesktopLocationBridge;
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

/**
 * Desktop blocks automatic Information Marketplace recipient-key registration
 * until multi-device recipient-key sync and rewrap lands in Phase 2.
 * Without this guard, unlocking on a new computer rotates the active P-256
 * recipient key and breaks decryption on existing phones and browsers.
 */
export function isDesktopMarketplaceMultiDeviceEnabled(): boolean {
  return getDesktopBridge()?.marketplaceMultiDeviceReady === true;
}
