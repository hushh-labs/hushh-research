"use client";

/**
 * PodAdkLiveClient: direct browser-to-pod ADK-native Live Voice client.
 *
 * Implements the same `VoiceLiveClientLike` seam used by `VoiceSessionProvider`
 * while speaking the native `adk_live` wire protocol directly to the owner's
 * pod (`POST /api/one/pod/live/session` -> `WS /api/one/pod/live/ws?ticket=...`),
 * so private owner audio never traverses the shared hub.
 *
 * Security invariants:
 * - Resumption handles returned by private pods are opaque pod-sealed tokens
 *   (`v1....`) held in memory only and cleared immediately on vault lock or
 *   account change (never written to localStorage or sessionStorage).
 * - Audio frames captured before `setupComplete` stay in a bounded onset
 *   buffer (<= 1.5s) and flush in order once the pod signals readiness.
 */

import {
  INPUT_SAMPLE_RATE,
  base64FromBytes,
  pcm16DurationMs,
} from "@/lib/one-voice/audio/pcm";
import {
  BACKLOG_DROP_BYTES,
  ONSET_BUFFER_MAX_MS,
  describeCloseCode,
  isResumableCloseCode,
  type AppContextInput,
  type LiveCloseInfo,
  type LiveSocket,
  type LiveSocketConstructor,
  type OneLiveClientOptions,
} from "@/lib/one-voice/live-client";
import {
  INPUT_MIME,
  ONE_VOICE_PROTOCOL_VERSION,
  OUTPUT_MIME,
  type PerfFrame,
  type ServerFrame,
} from "@/lib/one-voice/protocol";
import { VoiceUnavailableError } from "@/lib/one-voice/ticket";
import type { VoiceLiveClientLike } from "@/components/one-voice/voice-session-provider";

const SOCKET_OPEN = 1;
const DEFAULT_CONNECT_TIMEOUT_MS = 18_000;
const BACKLOG_RECOVER_BYTES = BACKLOG_DROP_BYTES / 2;

// Memory-only opaque sealed resumption refs keyed by `<uid>::<podBaseUrl>`.
const podResumptionHandles = new Map<string, string>();

export function clearPodLiveResumptionHandles(): void {
  podResumptionHandles.clear();
}

export function getPodLiveResumptionHandle(
  userId: string | null,
  podBaseUrl: string,
): string | null {
  if (!userId) return null;
  return podResumptionHandles.get(`${userId}::${podBaseUrl}`) ?? null;
}

type PodLiveSessionMintResponse = {
  ticket: string;
  session_id: string;
  expires_at: number;
  model: string;
  ws_path?: string;
};

export type PodAdkLiveClientConfig = {
  options: OneLiveClientOptions;
  podBaseUrl: string;
  localFlociPod?: boolean;
  userId: string | null;
  model?: string | null;
  voiceName?: string | null;
  /** Test seam for minting the pod ticket without network calls. */
  mintPodSession?: () => Promise<PodLiveSessionMintResponse>;
};

function toWebSocketBase(httpBase: string): string {
  const clean = httpBase.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(clean)) return "";
  return clean.replace(/^http/i, "ws");
}

function normalizeAdkAppContext(
  context: AppContextInput | null,
): Record<string, unknown> {
  if (!context) {
    return {
      route: typeof window !== "undefined" ? window.location.pathname : "/",
      screen: "one_chat",
    };
  }
  return {
    route: context.route ?? "/",
    screen: context.screen_id ?? "one_chat",
    ...(Array.isArray(context.available_action_ids)
      ? { executable_action_ids: context.available_action_ids }
      : {}),
    ...(context.screen_state ? { screen_state: context.screen_state } : {}),
  };
}

export class PodAdkLiveClient implements VoiceLiveClientLike {
  private readonly options: OneLiveClientOptions;
  private readonly podBaseUrl: string;
  private readonly localFlociPod: boolean;
  private readonly userId: string | null;
  private readonly fallbackModel: string;
  private readonly voiceName: string;
  private readonly mintPodSessionOverride?: () => Promise<PodLiveSessionMintResponse>;

  private socket: LiveSocket | null = null;
  private ready = false;
  private closed = false;
  private closeReported = false;
  private degraded = false;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private resolveConnect: (() => void) | null = null;
  private rejectConnect: ((error: Error) => void) | null = null;

  private sessionId = "";
  private activeModel = "";
  private conversationId = "";
  private turnSeq = 0;
  private activeTurnId = "pod_turn_1";
  private turnStarted = false;
  private latestAppContext: AppContextInput | null = null;
  private onsetQueue: Uint8Array[] = [];
  private onsetMs = 0;

  constructor(config: PodAdkLiveClientConfig) {
    this.options = config.options;
    this.podBaseUrl = config.podBaseUrl.trim().replace(/\/+$/, "");
    this.localFlociPod = Boolean(config.localFlociPod);
    this.userId = config.userId;
    this.fallbackModel = config.model || "gemini-3.8-live";
    this.voiceName = config.voiceName || "Kore";
    this.mintPodSessionOverride = config.mintPodSession;
  }

  get isReady(): boolean {
    return this.ready && !this.closed;
  }

  async connect(): Promise<void> {
    if (this.closed) {
      throw new VoiceUnavailableError("unknown", {
        message: "Voice session is closed.",
      });
    }
    const wsBase = toWebSocketBase(this.podBaseUrl);
    if (!wsBase) {
      throw new VoiceUnavailableError("not_configured", {
        message: "Private pod address is unavailable.",
      });
    }

    const auth = this.options.auth();
    this.conversationId = auth?.conversationId || "pod-live";

    const minted = await this.mintPodSession();
    if (this.closed) {
      throw new VoiceUnavailableError("unknown", {
        message: "Voice session cancelled.",
      });
    }

    this.sessionId = minted.session_id || `voice_${Date.now()}`;
    this.activeModel = minted.model || this.fallbackModel;
    const wsPath =
      minted.ws_path && minted.ws_path.startsWith("/")
        ? minted.ws_path
        : "/api/one/pod/live/ws";
    const wsUrl = `${wsBase}${wsPath}?ticket=${encodeURIComponent(minted.ticket)}`;

    const SocketCtor: LiveSocketConstructor =
      this.options.WebSocketImpl ??
      (WebSocket as unknown as LiveSocketConstructor);

    return new Promise<void>((resolve, reject) => {
      this.resolveConnect = resolve;
      this.rejectConnect = reject;
      const timeoutMs =
        this.options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
      this.connectTimer = setTimeout(() => {
        this.failConnect(
          new VoiceUnavailableError("timeout", {
            message: "Live voice connection timed out.",
          }),
        );
        this.close("connect_timeout");
      }, timeoutMs);

      let socket: LiveSocket;
      try {
        socket = new SocketCtor(wsUrl);
      } catch {
        this.failConnect(
          new VoiceUnavailableError("network", {
            message: "Could not open live voice connection to your pod.",
          }),
        );
        return;
      }
      this.socket = socket;

      socket.onopen = () => {
        if (this.closed) return;
        const resumptionHandle =
          this.options.resume && this.userId
            ? getPodLiveResumptionHandle(this.userId, this.podBaseUrl)
            : null;
        this.sendRaw({
          type: "runtime_bootstrap",
          runtime_credential_mode: "hushh_managed_vertex",
          voice_name: this.voiceName,
          ...(resumptionHandle ? { resumption_handle: resumptionHandle } : {}),
        });
        this.sendRaw({
          type: "app_context",
          appContext: normalizeAdkAppContext(this.latestAppContext),
        });
      };

      socket.onmessage = (event: MessageEvent) => {
        this.handleRawMessage(event.data);
      };

      socket.onerror = () => {
        if (!this.ready) {
          this.failConnect(
            new VoiceUnavailableError("network", {
              message: "Could not reach live voice on your pod.",
            }),
          );
        }
      };

      socket.onclose = (event: CloseEvent) => {
        const code = typeof event?.code === "number" ? event.code : 1006;
        const reason = describeCloseCode(code, event?.reason);
        if (!this.ready) {
          this.failConnect(
            new VoiceUnavailableError(
              code === 1008 || code === 4003
                ? "unauthorized"
                : "provider_unavailable",
              {
                message: reason || "Live voice closed before setup completed.",
              },
            ),
          );
        }
        this.reportClose({
          code,
          reason,
          clean: code === 1000,
          resumable: isResumableCloseCode(code) && code !== 1008,
        });
      };
    });
  }

  close(reason = "client_close"): void {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    this.clearConnectTimer();
    this.onsetQueue = [];
    this.onsetMs = 0;
    const ws = this.socket;
    this.socket = null;
    if (ws) {
      try {
        ws.close(1000, reason.slice(0, 120));
      } catch {
        // ignore close errors on already-closed sockets
      }
    }
    this.reportClose({
      code: 1000,
      reason,
      clean: true,
      resumable: false,
    });
  }

  sendAudio(pcm16: Uint8Array): boolean {
    if (this.closed || pcm16.byteLength === 0) return false;
    if (!this.ready) {
      const duration = pcm16DurationMs(pcm16.byteLength, INPUT_SAMPLE_RATE);
      if (this.onsetMs + duration > ONSET_BUFFER_MAX_MS) {
        return false;
      }
      this.onsetQueue.push(new Uint8Array(pcm16));
      this.onsetMs += duration;
      return true;
    }
    const ws = this.socket;
    if (!ws || ws.readyState !== SOCKET_OPEN) return false;
    if (ws.bufferedAmount > BACKLOG_DROP_BYTES) {
      this.setDegraded(true);
      return false;
    }
    if (this.degraded && ws.bufferedAmount < BACKLOG_RECOVER_BYTES) {
      this.setDegraded(false);
    }
    return this.sendRaw({
      realtimeInput: {
        audio: {
          data: base64FromBytes(pcm16),
          mimeType: INPUT_MIME,
        },
      },
    });
  }

  sendPerf(
    _metric: PerfFrame["metric"],
    _durationMs: number,
    _turnId?: string,
  ): boolean {
    return false;
  }

  sendText(text: string, requestId?: string): boolean {
    const clean = text.trim();
    if (!clean || !this.isReady) return false;
    const turnId = this.nextTurnId();
    // Echo the typed user turn locally so VoiceSessionProvider resolves its
    // typed-input acknowledgement timer and displays the user bubble cleanly.
    this.emitFrame({
      type: "transcript.input",
      text: clean,
      final: true,
      turn_id: turnId,
      ...(requestId ? { request_id: requestId } : {}),
    });
    this.emitFrame({
      type: "state",
      state: "understanding",
      turn_id: turnId,
    });
    return this.sendRaw({
      type: "user_text",
      text: clean,
    });
  }

  sendAppContext(context: AppContextInput): void {
    this.latestAppContext = context;
    if (!this.socket || this.socket.readyState !== SOCKET_OPEN) return;
    this.sendRaw({
      type: "app_context",
      appContext: normalizeAdkAppContext(context),
    });
  }

  pendingShown(_pendingActionId: string): boolean {
    return false;
  }

  confirm(
    _pendingActionId: string,
    _options: {
      receiptToken: string | null;
      firebaseIdToken?: string | null;
      consentVersion?: string | null;
    },
  ): boolean {
    return false;
  }

  cancel(options: {
    pendingActionId?: string | null;
    scope: "pending_action" | "turn" | "session";
  }): boolean {
    if (options.scope === "session") {
      this.close("cancelled");
      return true;
    }
    if (options.scope === "turn") {
      return this.interrupt();
    }
    return false;
  }

  chooseCandidate(_options: {
    kind?: "person" | "circle";
    id?: string | null;
    none?: boolean;
  }): boolean {
    return false;
  }

  clientStepResult(
    _stepId: string,
    _status: "ok" | "failed",
    _payload?: Record<string, unknown>,
  ): boolean {
    return false;
  }

  uiSettled(
    _directiveId: string,
    _status: "opened" | "failed" | "ignored",
  ): boolean {
    return false;
  }

  interrupt(): boolean {
    if (!this.isReady) return false;
    return this.sendRaw({ type: "interrupt" });
  }

  // -- internals ---------------------------------------------------------------

  private async mintPodSession(): Promise<PodLiveSessionMintResponse> {
    if (this.mintPodSessionOverride) {
      return this.mintPodSessionOverride();
    }

    let response: Response;
    if (this.localFlociPod) {
      const { mintLocalFlociPodSession } = await import(
        "@/lib/services/local-floci-pod-transport"
      );
      response = await mintLocalFlociPodSession(this.podBaseUrl, this.userId);
    } else {
      const { ApiService } = await import("@/lib/services/api-service");
      try {
        response = await ApiService.ownerPodRequest("live/session", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        });
      } catch (error) {
        if (error instanceof VoiceUnavailableError) throw error;
        const code =
          error && typeof error === "object" && "code" in error
            ? String((error as { code?: unknown }).code || "")
            : "";
        const message = error instanceof Error ? error.message : "";
        if (
          code.includes("POD_LIVE_CONSENT_REAPPROVAL_REQUIRED") ||
          message.includes("POD_LIVE_CONSENT_REAPPROVAL_REQUIRED")
        ) {
          throw new VoiceUnavailableError("consent_reapproval_required", {
            code: "consent_reapproval_required",
            status: 403,
            cause: error,
          });
        }
        throw new VoiceUnavailableError("provider_unavailable", {
          cause: error,
        });
      }
    }

    if (!response.ok) {
      const reason =
        response.status === 401 || response.status === 403
          ? "unauthorized"
          : response.status === 503
            ? "provider_unavailable"
            : "unknown";
      throw new VoiceUnavailableError(reason, {
        status: response.status,
        message: `Pod voice session unavailable (${response.status}).`,
      });
    }
    const payload = (await response.json()) as Partial<PodLiveSessionMintResponse>;
    if (!payload?.ticket) {
      throw new VoiceUnavailableError("provider_unavailable", {
        message: "Pod did not issue a voice session ticket.",
      });
    }
    return {
      ticket: payload.ticket,
      session_id: payload.session_id || `voice_${Date.now()}`,
      expires_at: Number(payload.expires_at || 0),
      model: payload.model || this.fallbackModel,
      ws_path: payload.ws_path || "/api/one/pod/live/ws",
    };
  }

  private handleRawMessage(raw: unknown): void {
    if (typeof raw !== "string" || this.closed) return;
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    if ("setupComplete" in msg) {
      this.ready = true;
      this.clearConnectTimer();
      const resumed = Boolean(
        this.options.resume &&
          this.userId &&
          getPodLiveResumptionHandle(this.userId, this.podBaseUrl),
      );
      this.emitFrame({
        type: "session.ready",
        protocol_version: ONE_VOICE_PROTOCOL_VERSION,
        session_id: this.sessionId,
        conversation_id: this.conversationId,
        model: this.activeModel || this.fallbackModel,
        resumed,
        idle_timeout_ms: 180_000,
        session_max_ms: 900_000,
        pending_actions: [],
        setup_progress: null,
        output_mime_type: OUTPUT_MIME,
        features: [],
      });
      this.flushOnsetBuffer();
      const resolve = this.resolveConnect;
      this.resolveConnect = null;
      this.rejectConnect = null;
      resolve?.();
      return;
    }

    const resumption = msg.sessionResumption as
      | { handle?: unknown }
      | undefined;
    if (
      resumption &&
      typeof resumption.handle === "string" &&
      resumption.handle.trim() &&
      this.userId
    ) {
      podResumptionHandles.set(
        `${this.userId}::${this.podBaseUrl}`,
        resumption.handle.trim(),
      );
    }

    if ("goAway" in msg) {
      this.emitFrame({
        type: "session.reconnect_required",
        reason: "go_away",
      });
      return;
    }

    const ended = msg.sessionEnded as
      | { reason?: unknown; resumable?: unknown }
      | undefined;
    if (ended && typeof ended === "object") {
      const reason = String(ended.reason || "runtime_error");
      const resumable = Boolean(ended.resumable);
      this.emitFrame({
        type: "error",
        code: reason,
        message:
          reason === "provider_unavailable"
            ? "Live voice is temporarily unavailable. You can type to One instead."
            : "Live voice ended unexpectedly. You can try again or type to One.",
      });
      this.reportClose({
        code: resumable ? 1001 : 1011,
        reason,
        clean: false,
        resumable,
      });
      return;
    }

    const inputTx = msg.inputTranscription as { text?: unknown } | undefined;
    if (inputTx && typeof inputTx.text === "string" && inputTx.text.trim()) {
      this.emitFrame({
        type: "transcript.input",
        text: inputTx.text,
        final: true,
        turn_id: this.activeTurnId,
      });
    }

    const outputTx = msg.outputTranscription as { text?: unknown } | undefined;
    if (outputTx && typeof outputTx.text === "string" && outputTx.text.trim()) {
      this.ensureModelTurnStarted();
      this.emitFrame({
        type: "transcript.output",
        text: outputTx.text,
        final: true,
        turn_id: this.activeTurnId,
      });
    }

    const serverContent = msg.serverContent as
      | {
          interrupted?: unknown;
          turnComplete?: unknown;
          modelTurn?: { parts?: Array<{ inlineData?: { data?: unknown; mimeType?: unknown } }> };
        }
      | undefined;
    if (!serverContent || typeof serverContent !== "object") return;

    const parts = serverContent.modelTurn?.parts;
    if (Array.isArray(parts)) {
      for (const part of parts) {
        const inlineData = part?.inlineData;
        if (
          inlineData &&
          typeof inlineData.data === "string" &&
          inlineData.data.length > 0
        ) {
          this.ensureModelTurnStarted();
          this.emitFrame({
            type: "audio",
            data: inlineData.data,
            mime_type:
              typeof inlineData.mimeType === "string" && inlineData.mimeType
                ? inlineData.mimeType
                : OUTPUT_MIME,
            turn_id: this.activeTurnId,
          });
        }
      }
    }

    if (serverContent.interrupted === true) {
      const turnId = this.activeTurnId;
      this.turnStarted = false;
      this.emitFrame({ type: "turn", state: "interrupted", turn_id: turnId });
      this.emitFrame({ type: "state", state: "listening", turn_id: turnId });
      this.nextTurnId();
      return;
    }

    if (serverContent.turnComplete === true) {
      const turnId = this.activeTurnId;
      this.turnStarted = false;
      this.emitFrame({ type: "turn", state: "model_end", turn_id: turnId });
      this.emitFrame({ type: "state", state: "listening", turn_id: turnId });
      this.nextTurnId();
    }
  }

  private ensureModelTurnStarted(): void {
    if (this.turnStarted) return;
    this.turnStarted = true;
    this.emitFrame({
      type: "turn",
      state: "model_start",
      turn_id: this.activeTurnId,
    });
    this.emitFrame({
      type: "state",
      state: "asking",
      turn_id: this.activeTurnId,
    });
  }

  private nextTurnId(): string {
    this.turnSeq += 1;
    this.activeTurnId = `pod_turn_${this.turnSeq}`;
    return this.activeTurnId;
  }

  private flushOnsetBuffer(): void {
    const queued = this.onsetQueue;
    this.onsetQueue = [];
    this.onsetMs = 0;
    for (const chunk of queued) {
      this.sendAudio(chunk);
    }
  }

  private sendRaw(payload: Record<string, unknown>): boolean {
    const ws = this.socket;
    if (!ws || ws.readyState !== SOCKET_OPEN) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  private emitFrame(frame: ServerFrame): void {
    if (this.closed) return;
    this.options.onFrame(frame);
  }

  private setDegraded(next: boolean): void {
    if (this.degraded === next) return;
    this.degraded = next;
    this.options.onDegraded?.(next);
  }

  private clearConnectTimer(): void {
    if (this.connectTimer !== null) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  private failConnect(error: Error): void {
    this.clearConnectTimer();
    const reject = this.rejectConnect;
    this.resolveConnect = null;
    this.rejectConnect = null;
    reject?.(error);
  }

  private reportClose(info: LiveCloseInfo): void {
    if (this.closeReported) return;
    this.closeReported = true;
    this.closed = true;
    this.ready = false;
    this.clearConnectTimer();
    this.options.onClose(info);
  }
}
