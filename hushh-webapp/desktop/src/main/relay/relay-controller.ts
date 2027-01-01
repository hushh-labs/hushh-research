// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import type { LocalInferenceEngine } from "../../../../lib/desktop/local-inference-engine";
import type { LocalModelsStatus } from "../../../../lib/desktop/models";
import type {
  RelayConnectionState,
  RelayPairInput,
  RelayStatus,
  RelayTrayAvailability,
} from "../../../../lib/desktop/relay";
import { evaluateRelayEligibility } from "./eligibility";
import {
  deleteTrustedDevice,
  fetchTrustedDeviceStatus,
  refreshDeviceIdToken,
  renewOrReAdmitSession,
  type EnrollmentDeps,
  type TrustedDeviceStatusResult,
} from "./enrollment";
import type { RelayPairingStore, StoredRelayPairing } from "./pairing";
import { RelayClient } from "./relay-client";
import type { RelaySettingsStore } from "./settings";

export interface RelayControllerOptions {
  settings: RelaySettingsStore;
  pairing: RelayPairingStore;
  engine: LocalInferenceEngine;
  getModelsStatus(): Promise<LocalModelsStatus | null>;
  getCachedModelsStatus(): LocalModelsStatus | null;
  getKeyringBackend(): string | null | undefined;
  isVaultUnlocked(): boolean;
  stopModel(): Promise<void>;
  applyOpenAtLogin(enabled: boolean): void;
  getTrayAvailability(): RelayTrayAvailability;
  onStatus(status: RelayStatus): void;
  hubOrigin?: string;
  fetchFn?: typeof fetch;
  platform?: NodeJS.Platform;
  heartbeatIntervalMs?: number;
  handshakeTimeoutMs?: number;
  firstOutputTimeoutMs?: number;
  totalTimeoutMs?: number;
}

const ID_TOKEN_MS = 50 * 60_000;

/**
 * Owns the "Use this computer's AI on my other devices" switch, pairing state,
 * slow-machine eligibility check, and outbound RelayClient lifecycle.
 */
export class RelayController {
  private client: RelayClient | null = null;
  private connectionState: RelayConnectionState = "disabled";
  private lastError: string | null = null;
  private modelsStatus: LocalModelsStatus | null;
  /** Lasts an hour. The pairing in the keychain can ask for the next one. */
  private idToken: { value: string; until: number } | null = null;

  constructor(private readonly options: RelayControllerOptions) {
    this.modelsStatus = options.getCachedModelsStatus();
    this.refreshState();
  }

  get enabled(): boolean {
    return this.options.settings.current.enabled;
  }

  get keepsModelAlive(): boolean {
    if (!this.enabled) return false;
    const pairing = this.options.pairing.load();
    if (!pairing) return false;
    return evaluateRelayEligibility(this.modelsStatus, this.options.getKeyringBackend()).eligible;
  }

  status(): RelayStatus {
    const settings = this.options.settings.current;
    const eligibility = evaluateRelayEligibility(
      this.modelsStatus,
      this.options.getKeyringBackend(),
    );
    const pairing = this.options.pairing.summary();
    return {
      enabled: settings.enabled,
      openAtLogin: settings.openAtLogin,
      openAtLoginOffered: settings.openAtLoginOffered,
      state: this.connectionState,
      paired: pairing !== null,
      pairing,
      eligibility,
      tray: this.options.getTrayAvailability(),
      lastError: this.lastError,
    };
  }

  async getStatus(): Promise<RelayStatus> {
    this.modelsStatus = await this.options.getModelsStatus().catch(() => this.modelsStatus);
    return this.status();
  }

  handleModelsStatus(status: LocalModelsStatus): void {
    this.modelsStatus = status;
    if (this.enabled) {
      const eligibility = evaluateRelayEligibility(status, this.options.getKeyringBackend());
      if (!eligibility.eligible && this.client) {
        this.disconnectClient();
        this.connectionState = "offline";
        this.lastError = eligibility.reason;
      } else if (eligibility.eligible && !this.client && this.options.pairing.load()) {
        this.connectClient();
      } else if (eligibility.eligible && this.client) {
        this.client.updateModelCatalog();
      }
    }
    this.emit();
  }

  private readonly getIdToken = async (): Promise<string | null> => {
    if (this.idToken && Date.now() < this.idToken.until) return this.idToken.value;
    const pairing = this.options.pairing.load();
    const deps = this.enrollmentDeps();
    if (!pairing?.signIn || !deps) return null;
    const { idToken, signIn } = await refreshDeviceIdToken(deps, pairing.signIn);
    const current = this.options.pairing.load();
    if (current?.deviceId !== pairing.deviceId) return null; // Unpaired meanwhile.
    if (signIn.refreshToken !== pairing.signIn.refreshToken) this.options.pairing.save({ ...current, signIn });
    this.idToken = { value: idToken, until: Date.now() + ID_TOKEN_MS };
    return idToken;
  };

  async reconnect(): Promise<RelayStatus> {
    if (!this.enabled) return this.status();
    if (this.client) {
      this.client.wake();
      return this.status();
    }
    this.modelsStatus = await this.options.getModelsStatus().catch(() => this.modelsStatus);
    this.connectIfReady();
    return this.emit();
  }

  async start(): Promise<void> {
    this.modelsStatus = await this.options.getModelsStatus().catch(() => this.modelsStatus);
    if (this.enabled) {
      this.connectIfReady();
    }
    this.emit();
  }

  async setEnabled(enabled: boolean): Promise<RelayStatus> {
    this.options.settings.update({ enabled });
    this.lastError = null;
    if (!enabled) {
      this.disconnectClient();
      this.connectionState = "disabled";
      if (!this.options.isVaultUnlocked()) {
        await this.options.stopModel();
      }
      return this.emit();
    }
    this.modelsStatus = await this.options.getModelsStatus().catch(() => this.modelsStatus);
    this.connectIfReady();
    return this.emit();
  }

  async setOpenAtLogin(enabled: boolean): Promise<RelayStatus> {
    this.options.applyOpenAtLogin(enabled);
    this.options.settings.update({ openAtLogin: enabled, openAtLoginOffered: true });
    return this.emit();
  }

  async markOpenAtLoginOffered(): Promise<RelayStatus> {
    this.options.settings.update({ openAtLoginOffered: true });
    return this.emit();
  }

  async pair(input: RelayPairInput): Promise<RelayStatus> {
    this.options.pairing.save(input);
    this.lastError = null;
    this.modelsStatus = await this.options.getModelsStatus().catch(() => this.modelsStatus);
    if (this.enabled) {
      this.disconnectClient();
      this.connectIfReady();
    } else {
      this.connectionState = "disabled";
    }
    return this.emit();
  }

  async unpair(): Promise<RelayStatus> {
    const existing = this.options.pairing.load();
    const known = this.idToken && Date.now() < this.idToken.until ? this.idToken.value : null;
    // First, so that no answer from the network and no model update can connect it again.
    this.disconnectClient();
    this.options.pairing.clear();
    this.idToken = null;
    this.lastError = null;
    // One opened at login for the phone, and nothing else here can turn that off.
    if (this.options.settings.current.openAtLogin) this.options.applyOpenAtLogin(false);
    this.options.settings.update({ openAtLogin: false, openAtLoginOffered: false });
    this.connectionState = this.enabled ? "unpaired" : "disabled";
    this.emit();
    const deps = this.enrollmentDeps();
    if (existing && deps) {
      const idToken = known ?? (existing.signIn &&
        (await refreshDeviceIdToken(deps, existing.signIn).catch(() => null))?.idToken);
      if (idToken) await deleteTrustedDevice(deps, { deviceId: existing.deviceId, idToken });
    }
    if (!this.options.isVaultUnlocked()) {
      await this.options.stopModel();
    }
    return this.emit();
  }

  shutdown(): void {
    this.disconnectClient();
  }

  private refreshState(): void {
    if (!this.enabled) {
      this.connectionState = "disabled";
      return;
    }
    if (!this.options.pairing.load()) {
      this.connectionState = "unpaired";
      return;
    }
    const eligibility = evaluateRelayEligibility(
      this.modelsStatus,
      this.options.getKeyringBackend(),
    );
    this.connectionState = "offline";
    this.lastError = eligibility.eligible ? null : eligibility.reason;
  }

  private connectIfReady(): void {
    const pairing = this.options.pairing.load();
    if (!pairing) {
      this.disconnectClient();
      this.connectionState = "unpaired";
      return;
    }
    const eligibility = evaluateRelayEligibility(
      this.modelsStatus,
      this.options.getKeyringBackend(),
    );
    if (!eligibility.eligible) {
      this.disconnectClient();
      this.connectionState = "offline";
      this.lastError = eligibility.reason;
      return;
    }
    this.connectClient();
  }

  private enrollmentDeps(): EnrollmentDeps | null {
    if (!this.options.hubOrigin) return null;
    return {
      hubOrigin: this.options.hubOrigin,
      fetchFn: this.options.fetchFn,
    };
  }

  private connectClient(): void {
    if (this.client) return;
    const pairing = this.options.pairing.load();
    if (!pairing) return;
    const deps = this.enrollmentDeps();
    const client = new RelayClient({
      pairing,
      engine: this.options.engine,
      getModelId: () => this.modelsStatus?.selectedId ?? null,
      heartbeatIntervalMs: this.options.heartbeatIntervalMs,
      handshakeTimeoutMs: this.options.handshakeTimeoutMs,
      firstOutputTimeoutMs: this.options.firstOutputTimeoutMs,
      totalTimeoutMs: this.options.totalTimeoutMs,
      onPairingUpdated: (updated) => {
        if (this.client !== client) return;
        this.options.pairing.save(updated);
      },
      renewSession: deps
        ? async (current: StoredRelayPairing) => {
            const updated = await renewOrReAdmitSession(deps, current, this.getIdToken);
            if (this.options.pairing.load()?.deviceId !== current.deviceId)
              throw new Error("This computer was unpaired meanwhile.");
            this.options.pairing.save(updated);
            return this.options.pairing.load() ?? { ...current, ...updated };
          }
        : undefined,
      checkDeviceStatus: deps
        ? async (afterActivationId?: string | null, signal?: AbortSignal): Promise<TrustedDeviceStatusResult> => {
            const idToken = await this.getIdToken();
            if (!idToken) {
              throw new Error("No active sign-in token.");
            }
            return fetchTrustedDeviceStatus(deps, {
              deviceId: pairing.deviceId,
              idToken,
              afterActivationId,
              signal,
            });
          }
        : undefined,
      onState: (state, error) => {
        if (this.client !== client) return;
        this.connectionState = state;
        this.lastError = error ?? null;
        this.emit();
      },
      onRevoked: (reason) => {
        if (this.client !== client) return;
        this.client = null;
        this.options.pairing.clear();
        this.idToken = null;
        this.connectionState = "revoked";
        this.lastError = reason;
        if (!this.options.isVaultUnlocked()) {
          void this.options.stopModel();
        }
        this.emit();
      },
    });
    this.client = client;
    client.start();
  }

  private disconnectClient(): void {
    const client = this.client;
    this.client = null;
    client?.stop();
  }

  private emit(): RelayStatus {
    const snapshot = this.status();
    this.options.onStatus(snapshot);
    return snapshot;
  }
}
