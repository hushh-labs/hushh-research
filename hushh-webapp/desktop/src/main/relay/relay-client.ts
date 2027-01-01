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
import { WsClient, type WsClientHandlers, type WsClientOptions } from "./ws-client";

export interface RelaySocket {
  readonly isOpen: boolean;
  sendText(text: string): void;
  close(code?: number, reason?: string): void;
}

export type RelaySocketFactory = (options: WsClientOptions, handlers: WsClientHandlers) => RelaySocket;

const HANDSHAKE_TIMEOUT_MS = 10_000;
const CONTEXT_TOKENS = 32_768;
const MAX_REQUEST_ID_LENGTH = 128;
const BASE_RECONNECT_MS = 1_000;
const MAX_RECONNECT_MS = 30_000;

const REVOKED_CLOSE_RE = /revoked|session ended|admission refused|binding refused/i;

export interface RelayClientOptions {
  pairing: StoredRelayPairing;
  engine: LocalInferenceEngine;
  getModelId(): string | null;
  onState(state: RelayConnectionState, error?: string | null): void;
  onRevoked(reason: string): void;
  /** Default 60 s; strictly capped below 120 s to beat the pod's 180 s reaper. */
  heartbeatIntervalMs?: number;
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
  private ws: RelaySocket | null = null;
  private envelope: PuppyEnvelope | null = null;
  private ready = false;
  private stopped = false;
  private revoked = false;
  private outboundSeq = 0;
  private inboundExpected = 1;
  private active: ActiveInference | null = null;
  private handshakeTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private ephemeral: ReturnType<typeof ephemeralX25519> | null = null;
  private readonly heartbeatIntervalMs: number;
  private readonly firstOutputTimeoutMs: number;
  private readonly totalTimeoutMs: number;
  private readonly reconnectBaseMs: number;

  constructor(private readonly options: RelayClientOptions) {
    const requestedHeartbeat = options.heartbeatIntervalMs ?? RELAY_HEARTBEAT_INTERVAL_MS;
    this.heartbeatIntervalMs = Math.min(
      Math.max(50, requestedHeartbeat),
      RELAY_MAX_HEARTBEAT_INTERVAL_MS - 1,
    );
    this.firstOutputTimeoutMs = options.firstOutputTimeoutMs ?? RELAY_FIRST_OUTPUT_TIMEOUT_MS;
    this.totalTimeoutMs = options.totalTimeoutMs ?? RELAY_TOTAL_TIMEOUT_MS;
    this.reconnectBaseMs = options.reconnectBaseMs ?? BASE_RECONNECT_MS;
  }

  start(): void {
    if (this.stopped || this.revoked || this.ws) return;
    this.dial();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    this.cancelActive();
    const ws = this.ws;
    this.ws = null;
    this.envelope = null;
    this.ready = false;
    ws?.close(1000, "disabled");
  }

  private dial(): void {
    if (this.stopped || this.revoked) return;
    this.options.onState("connecting", null);
    this.ready = false;
    this.envelope = null;
    this.outboundSeq = 0;
    this.inboundExpected = 1;
    this.ephemeral = ephemeralX25519();

    const { pairing } = this.options;
    const wsUrl = `${pairing.podUrl}/api/one/puppy/relay`;
    let socketError: string | null = null;

    const createSocket = this.options.createSocket ?? ((opts, handlers) => new WsClient(opts, handlers));
    const ws = createSocket(
      {
        url: wsUrl,
        headers: { Authorization: `Bearer ${pairing.sessionToken}` },
        maxFrameBytes: RELAY_MAX_FRAME_BYTES,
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
          }, HANDSHAKE_TIMEOUT_MS);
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
          if (this.stopped) return;
          if (code === 1008 && REVOKED_CLOSE_RE.test(reason)) {
            this.revoked = true;
            this.options.onState("revoked", reason || "Device pairing was revoked.");
            this.options.onRevoked(reason || "Device pairing was revoked.");
            return;
          }
          if (code === 1008) {
            this.stopped = true;
            this.options.onState("error", reason || socketError || "Relay refused connection.");
            return;
          }
          this.options.onState("offline", socketError || reason || "Disconnected from private agent.");
          this.scheduleReconnect();
        },
      },
    );
    this.ws = ws;
  }

  private sendHello(ws: RelaySocket): void {
    const { pairing } = this.options;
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
    const { pairing } = this.options;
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
    this.reconnectAttempt = 0;
    this.sendSealed(ws, buildModelCatalogFrame(this.options.getModelId()));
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
      inner.deviceId !== this.options.pairing.deviceId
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
          this.options.onState("connected", null);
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

  private clearConnectionTimers(): void {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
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
    if (this.stopped || this.revoked || this.reconnectTimer) return;
    const exp = Math.min(this.reconnectAttempt, 5);
    const delay = Math.min(this.reconnectBaseMs * 2 ** exp, MAX_RECONNECT_MS);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.dial();
    }, delay);
    this.reconnectTimer.unref?.();
  }
}
