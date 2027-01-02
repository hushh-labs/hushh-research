// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { createHash, generateKeyPairSync } from "node:crypto";

import type { LocalChatRequest, LocalInferenceEngine } from "../../../../lib/desktop/local-inference-engine";
import {
  deriveFrameKeyDeviceSide,
  DIR_DEVICE_TO_POD,
  DIR_POD_TO_DEVICE,
  PuppyEnvelope,
  PuppyEnvelopeError,
} from "../../../../lib/desktop/puppy-envelope";
import {
  RELAY_CAPABILITIES,
  RELAY_FIRST_OUTPUT_TIMEOUT_MS,
  RELAY_HEARTBEAT_INTERVAL_MS,
  RELAY_MAX_FRAME_BYTES,
  RELAY_MAX_HEARTBEAT_INTERVAL_MS,
  RELAY_TOTAL_TIMEOUT_MS,
  type RelayConnectionState,
} from "../../../../lib/desktop/relay";
import type { StoredRelayPairing } from "./pairing";
import { DeviceRevokedError, type TrustedDeviceStatusResult } from "./enrollment";
export { DeviceRevokedError };
import { WsClient, type WsClientHandlers, type WsClientOptions } from "./ws-client";

export interface RelaySocket {
  readonly isOpen: boolean;
  sendText(text: string): void;
  close(code?: number, reason?: string): void;
}

export type RelaySocketFactory = (options: WsClientOptions, handlers: WsClientHandlers) => RelaySocket;

const HANDSHAKE_TIMEOUT_MS = 30_000;
const CONTEXT_TOKENS = 32_768;
const MAX_REQUEST_ID_LENGTH = 128;
const BASE_RECONNECT_MS = 1_000;
const MAX_RECONNECT_MS = 30_000;
const SESSION_RENEW_SKEW_MS = 5 * 60_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

const SESSION_ENDED_CLOSE_RE = /session ended/i;
const REVOKED_CLOSE_RE = /revoked|admission refused|binding refused/i;
const IDLE_CLOSE_RE = /idle/i;
const AUTH_REFUSED_CLOSE_RE = /^HTTP (401|403)$/;

export interface RelayClientOptions {
  pairing: StoredRelayPairing;
  engine: LocalInferenceEngine;
  getModelId(): string | null;
  onState(state: RelayConnectionState, error?: string | null): void;
  onRevoked(reason: string): void;
  onPairingUpdated?(pairing: StoredRelayPairing): void;
  renewSession?(current: StoredRelayPairing): Promise<StoredRelayPairing>;
  checkDeviceStatus?(afterActivationId?: string | null, signal?: AbortSignal): Promise<TrustedDeviceStatusResult>;
  /** Default 60 s; strictly capped below 120 s to beat the pod's 180 s reaper. */
  heartbeatIntervalMs?: number;
  handshakeTimeoutMs?: number;
  firstOutputTimeoutMs?: number;
  totalTimeoutMs?: number;
  reconnectBaseMs?: number;
  createSocket?: RelaySocketFactory;
}

interface ActiveInference {
  requestId: string;
  controller: AbortController;
  firstOutputTimer: NodeJS.Timeout | null;
  totalTimer: NodeJS.Timeout | null;
  sawOutput: boolean;
}

function ephemeralX25519() {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  return {
    privateKey,
    publicKeyB64: spki.subarray(spki.length - 32).toString("base64"),
  };
}

function buildModelCatalogFrame(modelId: string | null) {
  const observedAt = Date.now();
  if (!modelId) {
    return {
      type: "model.catalog",
      status: "unavailable",
      defaultModel: "",
      models: [],
      catalogVersion: "",
      observedAt,
    };
  }
  const models = [modelId];
  const material = JSON.stringify({ defaultModel: modelId, models: [...models].sort() });
  const catalogVersion = createHash("sha256").update(material, "utf8").digest("hex");
  return {
    type: "model.catalog",
    status: "available",
    defaultModel: modelId,
    models: models.map((id) => ({ id })),
    catalogVersion,
    loadedContextTokens: { [modelId]: CONTEXT_TOKENS },
    observedAt,
  };
}

function translateRequest(frame: Record<string, unknown>, modelId: string | null): LocalChatRequest {
  const messages: Array<Record<string, unknown>> = [];
  if (typeof frame.systemInstruction === "string" && frame.systemInstruction) {
    messages.push({ role: "system", content: frame.systemInstruction });
  }
  const rawMessages = Array.isArray(frame.messages) ? frame.messages : [];
  for (const item of rawMessages) {
    if (!item || typeof item !== "object") continue;
    const msg = item as Record<string, unknown>;
    const role = String(msg.role ?? "");
    if (role === "user") {
      messages.push({ role: "user", content: typeof msg.text === "string" ? msg.text : "" });
    } else if (role === "assistant") {
      if (typeof msg.toolCallId === "string" && typeof msg.toolName === "string") {
        messages.push({
          role: "assistant",
          content: typeof msg.text === "string" ? msg.text : "",
          tool_calls: [
            {
              id: msg.toolCallId,
              type: "function",
              function: {
                name: msg.toolName,
                arguments: JSON.stringify(msg.toolArguments ?? {}),
              },
            },
          ],
        });
      } else {
        messages.push({ role: "assistant", content: typeof msg.text === "string" ? msg.text : "" });
      }
    } else if (role === "tool") {
      messages.push({
        role: "tool",
        tool_call_id: typeof msg.toolCallId === "string" ? msg.toolCallId : "",
        content: JSON.stringify(msg.toolResult ?? {}),
      });
    }
  }

  const rawTools = Array.isArray(frame.tools) ? frame.tools : [];
  const tools = rawTools
    .filter((tool): tool is Record<string, unknown> => !!tool && typeof tool === "object")
    .map((tool) => ({
      type: "function",
      function: {
        name: String(tool.name ?? ""),
        description: typeof tool.description === "string" ? tool.description : "",
        parameters:
          tool.parameters && typeof tool.parameters === "object" ? tool.parameters : { type: "object" },
      },
    }));

  let responseFormat: Record<string, unknown> | undefined;
  const rawFormat = frame.responseFormat;
  if (rawFormat && typeof rawFormat === "object") {
    const fmt = rawFormat as Record<string, unknown>;
    if (fmt.type === "json_schema" && fmt.jsonSchema && typeof fmt.jsonSchema === "object") {
      responseFormat = {
        type: "json_schema",
        json_schema: { name: "response", schema: fmt.jsonSchema },
      };
    } else if (fmt.type === "json") {
      responseFormat = { type: "json_object" };
    }
  }

  return {
    model: modelId ?? undefined,
    messages,
    ...(tools.length > 0 && { tools }),
    ...(responseFormat && { responseFormat }),
    ...(typeof frame.toolChoice === "string" &&
      ["auto", "required", "none"].includes(frame.toolChoice) && {
        toolChoice: frame.toolChoice as "auto" | "required" | "none",
      }),
    ...(typeof frame.temperature === "number" && { temperature: frame.temperature }),
    ...(typeof frame.maxOutputTokens === "number" && { maxTokens: frame.maxOutputTokens }),
  };
}

/**
 * Outbound sealed WebSocket client for WS /api/one/puppy/relay.
 * Answers inference.request frames ONLY using the local model engine; closes
 * fail-closed on any non-inference frame, never falls back to cloud inference,
 * and stops permanently if the pod revokes the device.
 */
export class RelayClient {
  private pairing: StoredRelayPairing;
  private ws: RelaySocket | null = null;
  private envelope: PuppyEnvelope | null = null;
  private ready = false;
  private stopped = false;
  private revoked = false;
  private standby = false;
  private renewing = false;
  private renewOnNextReconnect = false;
  private pendingRenewAfterTurn = false;
  private outboundSeq = 0;
  private inboundExpected = 1;
  private lastAdvertisedModelId: string | null = null;
  private lastActivationId = "";
  private active: ActiveInference | null = null;
  private handshakeTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private sessionRenewTimer: NodeJS.Timeout | null = null;
  private standbyAbort: AbortController | null = null;
  private reconnectAttempt = 0;
  private ephemeral: ReturnType<typeof ephemeralX25519> | null = null;
  private readonly heartbeatIntervalMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly firstOutputTimeoutMs: number;
  private readonly totalTimeoutMs: number;
  private readonly reconnectBaseMs: number;

  constructor(private readonly options: RelayClientOptions) {
    this.pairing = options.pairing;
    const requestedHeartbeat = options.heartbeatIntervalMs ?? RELAY_HEARTBEAT_INTERVAL_MS;
    this.heartbeatIntervalMs = Math.min(
      Math.max(50, requestedHeartbeat),
      RELAY_MAX_HEARTBEAT_INTERVAL_MS - 1,
    );
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
    this.firstOutputTimeoutMs = options.firstOutputTimeoutMs ?? RELAY_FIRST_OUTPUT_TIMEOUT_MS;
    this.totalTimeoutMs = options.totalTimeoutMs ?? RELAY_TOTAL_TIMEOUT_MS;
    this.reconnectBaseMs = options.reconnectBaseMs ?? BASE_RECONNECT_MS;
  }

  start(): void {
    if (this.stopped || this.revoked || this.ws) return;
    this.standby = false;
    this.dial();
  }

  wake(): void {
    if (this.stopped || this.revoked) return;
    this.cancelStandby();
    this.reconnectAttempt = 0;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (!this.ws) {
      this.dial();
    }
  }

  updateModelCatalog(): void {
    const modelId = this.options.getModelId() ?? null;
    if (this.stopped || this.revoked) return;
    if (this.standby) {
      if (modelId !== this.lastAdvertisedModelId) {
        this.wake();
      }
      return;
    }
    const ws = this.ws;
    if (!ws || !this.ready || !ws.isOpen) return;
    if (modelId === this.lastAdvertisedModelId) return;
    this.lastAdvertisedModelId = modelId;
    this.sendSealed(ws, buildModelCatalogFrame(modelId));
  }

  stop(): void {
    this.stopped = true;
    this.standby = false;
    this.renewOnNextReconnect = false;
    this.cancelStandby();
    this.clearTimers();
    this.cancelActive();
    const ws = this.ws;
    this.ws = null;
    this.envelope = null;
    this.ready = false;
    ws?.close(1000, "disabled");
  }

  private dial(): void {
    if (this.stopped || this.revoked || this.standby) return;
    this.options.onState("connecting", null);
    this.ready = false;
    this.envelope = null;
    this.outboundSeq = 0;
    this.inboundExpected = 1;
    this.ephemeral = ephemeralX25519();

    const { pairing } = this;
    const wsUrl = `${pairing.podUrl}/api/one/puppy/relay`;
    let socketError: string | null = null;

    const createSocket = this.options.createSocket ?? ((opts, handlers) => new WsClient(opts, handlers));
    const ws = createSocket(
      {
        url: wsUrl,
        headers: { Authorization: `Bearer ${pairing.sessionToken}` },
        maxFrameBytes: RELAY_MAX_FRAME_BYTES,
        connectTimeoutMs: this.handshakeTimeoutMs,
      },
      {
        onOpen: () => {
          if (this.ws !== ws) return;
          this.sendHello(ws);
          this.handshakeTimer = setTimeout(() => {
            if (!this.ready && this.ws === ws) {
              socketError = "Relay handshake timed out.";
              ws.close(1008, "handshake timeout");
            }
          }, this.handshakeTimeoutMs);
        },
        onMessage: (text) => {
          if (this.ws !== ws) return;
          this.onRawMessage(ws, text);
        },
        onError: (error) => {
          socketError = error.message;
        },
        onClose: (code, reason) => {
          if (this.ws !== ws) return;
          this.ws = null;
          this.ready = false;
          this.envelope = null;
          this.clearConnectionTimers();
          this.cancelActive();
          if (this.stopped || this.revoked) return;

          if (code === 1000 && IDLE_CLOSE_RE.test(reason)) {
            this.enterStandby();
            return;
          }

          if (SESSION_ENDED_CLOSE_RE.test(reason) || (code === 1008 && AUTH_REFUSED_CLOSE_RE.test(reason))) {
            this.options.onState("offline", "Renewing private agent session.");
            void this.renewAndReconnect(reason || socketError || "Session ended.");
            return;
          }

          if (code === 1008 && REVOKED_CLOSE_RE.test(reason)) {
            void this.handlePossibleRevocation(reason || socketError || "Device pairing was refused.");
            return;
          }

          // Transient server refusals (including cold-start 1008) back off instead of stopping forever.
          this.options.onState("offline", socketError || reason || "Disconnected from private agent.");
          this.scheduleReconnect();
        },
      },
    );
    this.ws = ws;
  }

  private sendHello(ws: RelaySocket): void {
    const { pairing } = this;
    const modelId = this.options.getModelId() ?? "";
    ws.sendText(
      JSON.stringify({
        type: "relay.hello",
        role: "device",
        deviceId: pairing.deviceId,
        deviceEphemeralPublicKey: this.ephemeral!.publicKeyB64,
        ...(modelId && { model: modelId }),
        capabilities: [...RELAY_CAPABILITIES],
      }),
    );
  }

  private onRawMessage(ws: RelaySocket, text: string): void {
    if (Buffer.byteLength(text, "utf8") > RELAY_MAX_FRAME_BYTES) {
      ws.close(1008, "frame too large");
      return;
    }
    let frame: Record<string, unknown>;
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("not an object");
      }
      frame = parsed as Record<string, unknown>;
    } catch {
      ws.close(1008, "invalid frame");
      return;
    }

    if (!this.ready) {
      this.handleReady(ws, frame);
      return;
    }

    const envelope = this.envelope;
    if (!envelope) {
      ws.close(1008, "missing envelope");
      return;
    }

    let inner: Record<string, unknown>;
    try {
      inner = envelope.open(frame, DIR_POD_TO_DEVICE, this.inboundExpected);
      this.inboundExpected += 1;
    } catch (error) {
      const message = error instanceof PuppyEnvelopeError ? error.message : "envelope refused";
      ws.close(1008, message);
      return;
    }

    this.handleInnerFrame(ws, inner);
  }

  private handleReady(ws: RelaySocket, frame: Record<string, unknown>): void {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
    if (
      frame.type !== "relay.ready" ||
      frame.role !== "device" ||
      frame.sealed !== true ||
      typeof frame.epoch !== "number" ||
      !Number.isSafeInteger(frame.epoch) ||
      frame.epoch < 1
    ) {
      ws.close(1008, "invalid ready frame");
      return;
    }
    const { pairing } = this;
    // Sealed for another key or an older session, nothing could be read.
    if (frame.epoch < pairing.epoch || (frame.podKeyId ?? pairing.podKeyId) !== pairing.podKeyId) {
      ws.close(1008, "pairing out of date");
      return;
    }
    try {
      const key = deriveFrameKeyDeviceSide(this.ephemeral!.privateKey, pairing.podPublicKey);
      this.envelope = new PuppyEnvelope(key, {
        hushhId: pairing.hushhId,
        deviceId: pairing.deviceId,
        sessionId: pairing.sessionId,
        epoch: frame.epoch,
      });
    } catch {
      ws.close(1008, "key agreement refused");
      return;
    }
    this.ready = true;
    this.standby = false;
    this.reconnectAttempt = 0;
    const modelId = this.options.getModelId() ?? null;
    this.lastAdvertisedModelId = modelId;
    this.sendSealed(ws, buildModelCatalogFrame(modelId));
    const expiresAt =
      typeof frame.sessionExpiresAt === "number" && Number.isFinite(frame.sessionExpiresAt)
        ? frame.sessionExpiresAt
        : pairing.sessionExpiresAtMs;
    if (expiresAt) {
      this.scheduleSessionRenewal(expiresAt);
    }
    this.heartbeatTimer = setInterval(() => {
      if (this.ws === ws && this.ready && ws.isOpen) {
        this.sendSealed(ws, {
          type: "relay.heartbeat",
          status: this.active ? "busy" : "ready",
        });
      }
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
    this.options.onState("connected", null);
  }

  private handleInnerFrame(ws: RelaySocket, inner: Record<string, unknown>): void {
    const kind = String(inner.type ?? "");
    if (kind === "inference.cancel") {
      const requestId = typeof inner.requestId === "string" ? inner.requestId : "";
      if (requestId && this.active?.requestId === requestId) {
        this.cancelActive();
        if (this.ready && this.ws === ws && ws.isOpen && !this.stopped && !this.revoked) {
          this.sendSealed(ws, { type: "relay.heartbeat", status: "ready" });
          this.options.onState("connected", null);
        }
      }
      return;
    }
    if (kind !== "inference.request") {
      // Strict inference-only boundary: reject any non-inference/control request fail-closed.
      ws.close(1008, "inference requests only");
      return;
    }

    const requestId = typeof inner.requestId === "string" ? inner.requestId : "";
    if (
      !requestId ||
      requestId.length > MAX_REQUEST_ID_LENGTH ||
      inner.deviceId !== this.pairing.deviceId
    ) {
      ws.close(1008, "request binding mismatch");
      return;
    }
    if (this.active) {
      this.sendSealed(ws, { type: "inference.error", requestId, code: "PUPPY_BUSY" });
      return;
    }

    const selectedModel = this.options.getModelId();
    const requestedModel = typeof inner.model === "string" ? inner.model : "";
    if (!selectedModel || (requestedModel && requestedModel !== "local" && requestedModel !== selectedModel)) {
      this.sendSealed(ws, { type: "inference.error", requestId, code: "PUPPY_MODEL_UNAVAILABLE" });
      return;
    }

    void this.runInference(ws, requestId, inner, selectedModel);
  }

  private async runInference(
    ws: RelaySocket,
    requestId: string,
    frame: Record<string, unknown>,
    modelId: string,
  ): Promise<void> {
    const controller = new AbortController();
    const active: ActiveInference = {
      requestId,
      controller,
      firstOutputTimer: null,
      totalTimer: null,
      sawOutput: false,
    };
    this.active = active;
    this.options.onState("busy", null);

    let timedOut = false;
    const triggerTimeout = () => {
      if (timedOut || this.active !== active) return;
      timedOut = true;
      controller.abort(new Error("PUPPY_TIMEOUT"));
    };
    active.firstOutputTimer = setTimeout(triggerTimeout, this.firstOutputTimeoutMs);
    active.totalTimer = setTimeout(triggerTimeout, this.totalTimeoutMs);

    const request = translateRequest(frame, modelId);
    const functionCalls: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];
    let reportedModel = modelId;

    try {
      for await (const chunk of this.options.engine.streamChat({
        ...request,
        signal: controller.signal,
      })) {
        if (controller.signal.aborted || this.ws !== ws || !ws.isOpen) break;
        if (chunk.reportedModel) reportedModel = chunk.reportedModel;
        if (!active.sawOutput && (chunk.text || chunk.reasoning || chunk.toolCalls?.length)) {
          active.sawOutput = true;
          if (active.firstOutputTimer) {
            clearTimeout(active.firstOutputTimer);
            active.firstOutputTimer = null;
          }
        }
        if (chunk.text || chunk.reasoning) {
          this.sendSealed(ws, {
            type: "inference.delta",
            requestId,
            model: reportedModel,
            ...(chunk.text && { text: chunk.text }),
            ...(chunk.reasoning && { reasoning: chunk.reasoning }),
          });
        }
        if (chunk.toolCalls?.length) {
          for (const call of chunk.toolCalls) {
            let args: Record<string, unknown> = {};
            try {
              const parsed = JSON.parse(call.argumentsJson);
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                args = parsed as Record<string, unknown>;
              }
            } catch {
              args = {};
            }
            functionCalls.push({ id: call.id, name: call.name, args });
          }
        }
      }
      if (timedOut && this.ws === ws && ws.isOpen) {
        this.sendSealed(ws, { type: "inference.error", requestId, code: "PUPPY_TIMEOUT" });
      } else if (!controller.signal.aborted && this.ws === ws && ws.isOpen) {
        if (functionCalls.length > 0) {
          this.sendSealed(ws, {
            type: "inference.result",
            requestId,
            model: reportedModel,
            functionCalls,
          });
        } else {
          this.sendSealed(ws, {
            type: "inference.done",
            requestId,
            model: reportedModel,
          });
        }
      }
    } catch (error) {
      if (this.ws !== ws || !ws.isOpen) return;
      if (timedOut) {
        this.sendSealed(ws, { type: "inference.error", requestId, code: "PUPPY_TIMEOUT" });
      } else if (!controller.signal.aborted) {
        const code =
          error && typeof error === "object" && "code" in error && error.code === "no_model"
            ? "PUPPY_MODEL_UNAVAILABLE"
            : "PUPPY_OFFLINE";
        this.sendSealed(ws, { type: "inference.error", requestId, code });
      }
    } finally {
      if (active.firstOutputTimer) clearTimeout(active.firstOutputTimer);
      if (active.totalTimer) clearTimeout(active.totalTimer);
      if (this.active === active) {
        this.active = null;
        if (this.ready && this.ws === ws && !this.stopped && !this.revoked) {
          if (ws.isOpen) {
            this.sendSealed(ws, { type: "relay.heartbeat", status: "ready" });
          }
          if (this.pendingRenewAfterTurn) {
            this.pendingRenewAfterTurn = false;
            void this.proactiveRenew();
          } else {
            this.options.onState("connected", null);
          }
        }
      }
    }
  }

  private sendSealed(ws: RelaySocket, frame: Record<string, unknown>): void {
    const envelope = this.envelope;
    if (!envelope || !ws.isOpen) return;
    this.outboundSeq += 1;
    const sealed = envelope.seal(frame, DIR_DEVICE_TO_POD, this.outboundSeq);
    ws.sendText(JSON.stringify(sealed));
  }

  private cancelActive(): void {
    const current = this.active;
    if (!current) return;
    this.active = null;
    if (current.firstOutputTimer) clearTimeout(current.firstOutputTimer);
    if (current.totalTimer) clearTimeout(current.totalTimer);
    current.controller.abort(new Error("CANCELLED"));
  }

  private scheduleSessionRenewal(expiresAtMs: number): void {
    if (this.sessionRenewTimer) {
      clearTimeout(this.sessionRenewTimer);
      this.sessionRenewTimer = null;
    }
    if (!this.options.renewSession) return;
    const remainingMs = expiresAtMs - Date.now();
    if (remainingMs <= 0) {
      this.sessionRenewTimer = setTimeout(() => {
        this.sessionRenewTimer = null;
        void this.proactiveRenew();
      }, 0);
      this.sessionRenewTimer.unref?.();
      return;
    }
    const leadMs = Math.min(SESSION_RENEW_SKEW_MS, Math.floor(remainingMs * 0.2));
    const delayMs = Math.min(Math.max(100, remainingMs - leadMs), MAX_TIMEOUT_MS);
    this.sessionRenewTimer = setTimeout(() => {
      this.sessionRenewTimer = null;
      void this.proactiveRenew();
    }, delayMs);
    this.sessionRenewTimer.unref?.();
  }

  private async proactiveRenew(): Promise<void> {
    if (this.stopped || this.revoked || this.renewing || !this.options.renewSession) return;
    if (this.active) {
      this.pendingRenewAfterTurn = true;
      return;
    }
    this.renewing = true;
    try {
      const updated = await this.options.renewSession(this.pairing);
      if (this.stopped || this.revoked) return;
      this.pairing = updated;
      this.options.onPairingUpdated?.(updated);
      // Re-dial cleanly with the renewed session token so the pod link stays valid.
      const prev = this.ws;
      this.ws = null;
      this.ready = false;
      this.envelope = null;
      this.clearConnectionTimers();
      prev?.close(1000, "session renewed");
      if (!this.standby) {
        this.dial();
      }
    } catch (error) {
      if (this.stopped || this.revoked) return;
      if (error instanceof DeviceRevokedError) {
        await this.handlePossibleRevocation(error.message);
      } else {
        // Keep the existing session and retry later instead of wiping pairing.
        this.scheduleReconnect();
      }
    } finally {
      this.renewing = false;
    }
  }

  private async renewAndReconnect(fallbackReason: string): Promise<void> {
    if (this.stopped || this.revoked || this.renewing) return;
    if (!this.options.renewSession) {
      this.options.onState("offline", fallbackReason);
      this.scheduleReconnect();
      return;
    }
    this.renewing = true;
    try {
      const updated = await this.options.renewSession(this.pairing);
      if (this.stopped || this.revoked) return;
      this.pairing = updated;
      this.options.onPairingUpdated?.(updated);
      this.reconnectAttempt = 0;
      this.renewOnNextReconnect = false;
      this.dial();
    } catch (error) {
      if (this.stopped || this.revoked) return;
      if (error instanceof DeviceRevokedError) {
        await this.handlePossibleRevocation(error.message);
      } else {
        this.options.onState("offline", fallbackReason);
        this.scheduleReconnect();
      }
    } finally {
      this.renewing = false;
    }
  }

  private async handlePossibleRevocation(reason: string): Promise<void> {
    if (this.stopped || this.revoked) return;
    if (this.options.checkDeviceStatus) {
      try {
        const status = await this.options.checkDeviceStatus(null);
        if (this.stopped || this.revoked) return;
        if (status.status !== "active") {
          this.confirmRevoked(reason);
          return;
        }
        // Hub says the device is still active; avoid recursive call while renewing.
        if (this.renewing) {
          this.renewOnNextReconnect = true;
          this.options.onState("offline", reason);
          this.scheduleReconnect();
          return;
        }
        void this.renewAndReconnect(reason);
        return;
      } catch {
        // Failed lookup is never proof of revocation; retry with backoff.
        this.options.onState("offline", reason);
        this.scheduleReconnect();
        return;
      }
    }
    if (/revoked/i.test(reason)) {
      this.confirmRevoked(reason);
      return;
    }
    this.options.onState("offline", reason);
    this.scheduleReconnect();
  }

  private confirmRevoked(reason: string): void {
    if (this.revoked) return;
    this.revoked = true;
    this.standby = false;
    this.renewOnNextReconnect = false;
    this.cancelStandby();
    this.clearTimers();
    this.options.onState("revoked", reason || "Device pairing was revoked.");
    this.options.onRevoked(reason || "Device pairing was revoked.");
  }

  private enterStandby(): void {
    if (this.stopped || this.revoked) return;
    this.standby = true;
    this.clearTimers();
    this.options.onState("standby", null);
    if (!this.options.checkDeviceStatus) return;
    this.cancelStandby();
    const controller = new AbortController();
    this.standbyAbort = controller;
    void this.runStandbyPoll(controller);
  }

  private async runStandbyPoll(controller: AbortController): Promise<void> {
    let errorAttempt = 0;
    while (!this.stopped && !this.revoked && this.standby && !controller.signal.aborted) {
      try {
        const status = await this.options.checkDeviceStatus!(
          this.lastActivationId,
          controller.signal,
        );
        if (this.stopped || this.revoked || !this.standby || controller.signal.aborted) return;
        errorAttempt = 0;
        if (status.status !== "active") {
          this.confirmRevoked("Device pairing was revoked.");
          return;
        }
        const hint = status.puppyActivation;
        if (hint && hint.id && hint.id !== this.lastActivationId) {
          this.lastActivationId = hint.id;
          this.standby = false;
          this.standbyAbort = null;
          this.reconnectAttempt = 0;
          this.dial();
          return;
        }
        if (status.puppyModelSelection) {
          this.standby = false;
          this.standbyAbort = null;
          this.reconnectAttempt = 0;
          this.dial();
          return;
        }
      } catch {
        if (this.stopped || this.revoked || !this.standby || controller.signal.aborted) return;
        const exp = Math.min(errorAttempt, 5);
        const delay = Math.min(this.reconnectBaseMs * 2 ** exp, MAX_RECONNECT_MS);
        errorAttempt += 1;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delay);
          timer.unref?.();
          controller.signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
      }
    }
  }

  private cancelStandby(): void {
    const current = this.standbyAbort;
    this.standbyAbort = null;
    current?.abort();
  }

  private clearConnectionTimers(): void {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.sessionRenewTimer) {
      clearTimeout(this.sessionRenewTimer);
      this.sessionRenewTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearConnectionTimers();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.revoked || this.standby || this.reconnectTimer) return;
    const exp = Math.min(this.reconnectAttempt, 5);
    const delay = Math.min(this.reconnectBaseMs * 2 ** exp, MAX_RECONNECT_MS);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.renewOnNextReconnect) {
        this.renewOnNextReconnect = false;
        void this.renewAndReconnect("Session renewal retry");
        return;
      }
      this.dial();
    }, delay);
    this.reconnectTimer.unref?.();
  }
}
