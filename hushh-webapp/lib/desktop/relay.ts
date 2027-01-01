// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

export const RELAY_SETTING_LABEL = "Use this computer's AI on my other devices";
export const OPEN_AT_LOGIN_LABEL = "Open at login";

/** Strictly below 120 s so the pod's 180 s silence reaper never evicts live links. */
export const RELAY_HEARTBEAT_INTERVAL_MS = 60_000;
export const RELAY_MAX_HEARTBEAT_INTERVAL_MS = 120_000;
/** Matches pod broker limits in consent-protocol/hushh_mcp/services/puppy_broker.py. */
export const RELAY_FIRST_OUTPUT_TIMEOUT_MS = 95_000;
export const RELAY_INTER_FRAME_TIMEOUT_MS = 65_000;
export const RELAY_TOTAL_TIMEOUT_MS = 120_000;
export const RELAY_MAX_FRAME_BYTES = 1_048_576;

export const RELAY_CAPABILITIES = ["tool_calling", "json_schema", "streaming"] as const;

export type RelayConnectionState =
  | "disabled"
  | "unpaired"
  | "connecting"
  | "connected"
  | "busy"
  | "standby"
  | "offline"
  | "revoked"
  | "error";

export type RelayIneligibilityReason =
  | "no_model"
  | "model_too_slow"
  | "keyring_unavailable"
  | "keyring_plaintext_refused"
  | "keyring_locked";

export interface RelayEligibility {
  eligible: boolean;
  reason: RelayIneligibilityReason | null;
  modelId: string | null;
  speed: "fast" | "good" | "slow" | null;
}

export interface RelayTrayAvailability {
  supported: boolean;
  reason: string | null;
}

export interface RelayPairingSummary {
  deviceId: string;
  podUrl: string;
  podKeyId: string;
  pairedAtMs: number;
}

export interface RelayStatus {
  enabled: boolean;
  openAtLogin: boolean;
  openAtLoginOffered: boolean;
  state: RelayConnectionState;
  paired: boolean;
  pairing: RelayPairingSummary | null;
  eligibility: RelayEligibility;
  tray: RelayTrayAvailability;
  lastError: string | null;
}

export interface RelayPairInput {
  podUrl: string;
  podPublicKey: string;
  podKeyId: string;
  hushhId: string;
  deviceId: string;
  sessionId: string;
  sessionToken: string;
  epoch: number;
  sessionExpiresAtMs?: number;
  bindingExpiresAtMs?: number;
  bindingVersion?: number;
  devicePrivateKeyPkcs8B64?: string;
  devicePublicKeySpkiB64?: string;
}

export interface RelayEnrollInput {
  idToken: string;
  deviceId: string;
  vaultOwnerToken?: string;
  deviceName?: string;
  platform?: "macos" | "windows" | "linux";
}

export interface DesktopRelayBridge {
  getStatus(): Promise<RelayStatus>;
  onStatus(listener: (status: RelayStatus) => void): () => void;
  onPairRequested?(listener: () => void): () => void;
  setEnabled(enabled: boolean): Promise<RelayStatus>;
  setOpenAtLogin(enabled: boolean): Promise<RelayStatus>;
  markOpenAtLoginOffered(): Promise<RelayStatus>;
  setAuthToken?(token: string | null): Promise<void>;
  enroll?(input: RelayEnrollInput): Promise<RelayStatus>;
  reconnect?(): Promise<RelayStatus>;
  pair(input: RelayPairInput): Promise<RelayStatus>;
  unpair(): Promise<RelayStatus>;
}
