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
import type { RelayPairingStore } from "./pairing";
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
  heartbeatIntervalMs?: number;
  firstOutputTimeoutMs?: number;
  totalTimeoutMs?: number;
}

/**
 * Owns the "Use this computer's AI on my other devices" switch, pairing state,
 * slow-machine eligibility check, and outbound RelayClient lifecycle.
 */
export class RelayController {
  private client: RelayClient | null = null;
  private connectionState: RelayConnectionState = "disabled";
  private lastError: string | null = null;
  private modelsStatus: LocalModelsStatus | null;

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
      }
    }
    this.emit();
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
    this.disconnectClient();
    this.options.pairing.clear();
    this.lastError = null;
    this.connectionState = this.enabled ? "unpaired" : "disabled";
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

  private connectClient(): void {
    if (this.client) return;
    const pairing = this.options.pairing.load();
    if (!pairing) return;
    const client = new RelayClient({
      pairing,
      engine: this.options.engine,
      getModelId: () => this.modelsStatus?.selectedId ?? null,
      heartbeatIntervalMs: this.options.heartbeatIntervalMs,
      firstOutputTimeoutMs: this.options.firstOutputTimeoutMs,
      totalTimeoutMs: this.options.totalTimeoutMs,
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
