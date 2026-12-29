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
  rmsPcm16,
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
  type EntityCardPayload,
  type PerfFrame,
  type ServerFrame,
  type ToolResultPublic,
  type UiDirectiveKind,
} from "@/lib/one-voice/protocol";
import { PERF_MAX_DURATION_MS, performanceNow } from "@/lib/one-voice/performance";
import {
  AgentWakeTimeoutError,
  sendWhileAgentWakes,
} from "@/lib/agent/owner-pod-wake";
import { VoiceUnavailableError } from "@/lib/one-voice/ticket";
import type { VoiceLiveClientLike } from "@/components/one-voice/voice-session-provider";

const SOCKET_OPEN = 1;
const DEFAULT_CONNECT_TIMEOUT_MS = 18_000;
/** Covers a 30 to 40 s cold wake of a sleeping private pod before giving up. */
const DEFAULT_MINT_TIMEOUT_MS = 60_000;
/** How long an error waits for the close event that says why, before reporting on its own. */
const SOCKET_ERROR_CLOSE_GRACE_MS = 500;
const BACKLOG_RECOVER_BYTES = BACKLOG_DROP_BYTES / 2;
/**
 * How far microphone audio may run ahead of real time. A busy main thread
 * delivers several 20 ms frames at once and every one of them is speech, so a
 * minimum gap between frames would cut words. Audio past this lead is the
 * backlog of a long stall, which would reach the model as speech in the past.
 */
export const PACING_MAX_LEAD_MS = 500;
/** Ready to hand over this long after the provider says it is closing. */
const GO_AWAY_HANDOFF_WINDOW_MS = 90_000;
/** A prepared ticket must outlive the socket handshake that spends it. */
const PREPARED_TICKET_MARGIN_MS = 5_000;
const POD_TURN_ID = /^pod_turn_\d{1,6}$/;

const ONSET_MIN_RMS = 0.02;
const ONSET_OVER_FLOOR = 3;
const ONSET_HOLD_MS = 60;
const ONSET_RELEASE_MS = 500;
const ONSET_COOLDOWN_MS = 1_000;
const ONSET_MAX_GAP_MS = 250;
const NOISE_FLOOR_START = 0.005;
const NOISE_FLOOR_MAX = 0.05;

/**
 * Reports the start of speech once per utterance, from loudness alone.
 *
 * The threshold rides above the room's own noise, speech must hold for 60 ms,
 * and half a second of quiet ends the utterance. This is a hint and nothing
 * more: the pod waits for transcribed words before it treats it as a request.
 */
export class SpeechOnsetDetector {
  private floor = NOISE_FLOOR_START;
  private loudMs = 0;
  private quietMs = 0;
  private speaking = false;
  private reported = false;
  private lastFrameAt: number | null = null;
  private lastReportAt: number | null = null;

  /** True on the one frame where a new utterance should be reported. */
  observe(level: number, frameMs: number, at: number): boolean {
    // A mute or a half-duplex gate stops the frames, which ends the utterance.
    if (this.lastFrameAt !== null && at - this.lastFrameAt > ONSET_MAX_GAP_MS)
      this.endUtterance();
    this.lastFrameAt = at;

    if (level >= Math.max(ONSET_MIN_RMS, this.floor * ONSET_OVER_FLOOR)) {
      this.quietMs = 0;
      this.loudMs += frameMs;
      if (this.loudMs >= ONSET_HOLD_MS) this.speaking = true;
    } else {
      this.loudMs = 0;
      this.quietMs += frameMs;
      if (!this.speaking)
        this.floor = Math.min(NOISE_FLOOR_MAX, this.floor + (level - this.floor) * 0.05);
      else if (this.quietMs >= ONSET_RELEASE_MS) this.endUtterance();
    }
    if (!this.speaking || this.reported) return false;
    if (this.lastReportAt !== null && at - this.lastReportAt < ONSET_COOLDOWN_MS)
      return false;
    this.reported = true;
    this.lastReportAt = at;
    return true;
  }

  /** A new turn may be spoken without a pause, or over steady noise. */
  rearm(): void {
    this.reported = false;
  }

  private endUtterance(): void {
    this.loudMs = 0;
    this.quietMs = 0;
    this.speaking = false;
    this.reported = false;
  }
}

// Memory-only opaque sealed resumption refs keyed by `<uid>::<podBaseUrl>`.
const podResumptionHandles = new Map<string, string>();

// A ticket minted ahead of a provider close, for the reconnect that follows.
const preparedPodSessions = new Map<string, PodLiveSessionMintResponse>();

export function clearPodLiveResumptionHandles(): void {
  podResumptionHandles.clear();
  preparedPodSessions.clear();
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

type TrackedPodDirective = {
  directiveId: string;
  actionId: string;
  contextRevision: string;
  tool: string;
  summary: string;
  slots: Record<string, unknown>;
  expiresAt: string | null;
  requiresTap: boolean;
  needsConfirmation: boolean;
  receipt: string | null;
};

const DIRECT_UI_DIRECTIVE_KINDS = new Set<UiDirectiveKind>([
  "navigate",
  "refresh",
  "publish_location_envelopes",
  "request_os_permission",
  "open_share_sheet",
  "focus_pending_action",
  "open_mail",
  "open_draft",
]);

const GATEWAY_ACTION_TOOL_MAP: Readonly<Record<string, string>> = {
  "location.share_selected": "share_with",
  "location.stop_share": "stop_share",
  "location.create_circle": "create_circle",
  "location.rename_circle": "rename_circle",
  "location.delete_circle": "delete_circle",
  "location.add_circle_member": "add_circle_member",
  "location.remove_circle_member": "remove_circle_member",
  "location.create_public_link": "create_public_link",
  "location.revoke_public_link": "revoke_public_link",
  "location.trigger_sos": "trigger_save_my_soul",
  "location.stop_sos": "stop_save_my_soul",
  "location.enable_sharing": "turn_sharing_on",
  "location.disable_sharing": "turn_sharing_off",
  "location.set_precision": "set_precision",
  "location.check_in": "create_check_in",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cleanText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function admissionFailure(
  status?: number,
  cause?: unknown,
  code: "pod_admission_failed" | "voice_session_auth_failed" = "pod_admission_failed",
): VoiceUnavailableError {
  return new VoiceUnavailableError("unauthorized", {
    code,
    message: "Voice couldn't verify access. Try again.",
    status,
    cause,
  });
}

// Only recognized machine codes can select recovery. Never surface backend prose.
function mintFailure(value: unknown, status?: number): VoiceUnavailableError {
  const body = isRecord(value) ? value : {};
  const detail = isRecord(body.detail) ? body.detail : {};
  const cause = status === undefined ? value : undefined;
  const code = (
    cleanText(detail.code) || cleanText(body.code) ||
    cleanText(detail.message) || cleanText(body.message)
  ).toUpperCase();
  // live-grants wraps hub refusals in chatAuthorityRefusal before the pod POST.
  const wrapped = /^POD_CHAT_AUTHORITY_UNAVAILABLE:(\d{3})(?::([A-Z_]+))?$/.exec(code);
  if (wrapped && status === undefined) status = Number(wrapped[1]);
  switch (wrapped?.[2] ?? code) {
    case "POD_LIVE_CONSENT_REAPPROVAL_REQUIRED":
    case "POD_VOICE_CONSENT_REQUIRED":
    case "CONSENT_REAPPROVAL_REQUIRED":
      return new VoiceUnavailableError("consent_reapproval_required", {
        code: "consent_reapproval_required",
        status: status ?? 403,
        cause,
      });
    case "PRIVATE_AGENT_SIGN_IN_REQUIRED":
    case "AUTH":
    case "AUTH_MISSING":
    case "VAULT_LOCKED":
      return new VoiceUnavailableError("auth_missing", { status, cause });
    case "POD_VOICE_UNAVAILABLE":
    case "PROVIDER_UNAVAILABLE":
      return new VoiceUnavailableError("provider_unavailable", { status, cause });
    case "VOICE_SESSION_AUTH_FAILED":
      return admissionFailure(status, cause, "voice_session_auth_failed");
    case "SANDBOX_CALLER_UNAUTHORIZED":
    case "POD_ADMISSION_FAILED":
      return admissionFailure(status, cause);
  }
  if (status === 401 || status === 403 || code.startsWith("POD_ADMISSION_REFUSED:")) {
    return admissionFailure(status, cause);
  }
  return new VoiceUnavailableError(
    status === undefined || status === 503 ? "provider_unavailable" : "unknown",
    { status, cause },
  );
}

function humanizeSlug(value: string): string {
  const spaced = value
    .replace(/[._-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return spaced ? `${spaced[0]!.toUpperCase()}${spaced.slice(1)}` : "Action";
}

function mapGatewayActionToVoiceTool(actionId: string): string {
  const clean = cleanText(actionId);
  if (!clean) return "app_action";
  if (clean.startsWith("route.")) return "open_screen";
  const mapped = GATEWAY_ACTION_TOOL_MAP[clean];
  if (mapped) return mapped;
  const tail = clean.split(".").pop();
  return tail || clean;
}

function extractSpokenFacts(
  primary: Record<string, unknown>,
  secondary: Record<string, unknown>,
): string[] {
  const raw = Array.isArray(primary.spoken_facts)
    ? primary.spoken_facts
    : Array.isArray(secondary.spoken_facts)
      ? secondary.spoken_facts
      : [];
  const facts = raw
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim());
  if (facts.length > 0) return facts;
  const fallback =
    cleanText(primary.message) ||
    cleanText(secondary.message) ||
    cleanText(secondary.heading) ||
    cleanText(secondary.label);
  return fallback ? [fallback] : [];
}

function buildToolResultFromTrace(
  trace: Record<string, unknown>,
  callId: string,
  turnId: string,
): ServerFrame | null {
  const kind = cleanText(trace.kind);
  const payload = isRecord(trace.payload) ? trace.payload : {};

  if (kind === "people_list") {
    const rawItems = Array.isArray(payload.items) ? payload.items : [];
    const connected = rawItems
      .filter(isRecord)
      .map((item) => {
        const displayName = cleanText(item.name) || cleanText(item.display_name);
        if (!displayName) return null;
        const detail = cleanText(item.detail).toLowerCase();
        const relationship = detail.includes("asked") || detail.includes("incoming")
          ? "pending_incoming"
          : detail.includes("pending") || detail.includes("request")
            ? "pending_outgoing"
            : "connected";
        return {
          user_id: cleanText(item.id) || cleanText(item.user_id) || undefined,
          display_name: displayName,
          photo_url: cleanText(item.photoUrl) || cleanText(item.photo_url) || null,
          relationship,
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
    const heading = cleanText(payload.heading) || "People";
    const status = connected.length > 0 ? "ok" : "empty";
    return {
      type: "tool.result",
      call_id: callId,
      turn_id: turnId,
      tool: cleanText(trace.tool) || "list_people",
      status,
      ok: true,
      result_public: {
        status,
        spoken_facts: [heading],
        connected,
      },
    };
  }

  if (kind === "circles_list") {
    const rawItems = Array.isArray(payload.items) ? payload.items : [];
    const circles = rawItems
      .filter(isRecord)
      .map((item) => {
        const name = cleanText(item.name);
        if (!name) return null;
        const detail = cleanText(item.detail);
        const countMatch = /(\d+)\s+member/i.exec(detail);
        const memberCount = countMatch ? Number(countMatch[1]) : undefined;
        const isOwner = /\bowner\b/i.test(detail);
        return {
          circle_id: cleanText(item.id) || cleanText(item.circle_id) || undefined,
          name,
          ...(memberCount !== undefined ? { member_count: memberCount } : {}),
          ...(isOwner ? { is_owner: true } : {}),
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
    const heading = cleanText(payload.heading) || "Your circles";
    const status = circles.length > 0 ? "ok" : "empty";
    return {
      type: "tool.result",
      call_id: callId,
      turn_id: turnId,
      tool: cleanText(trace.tool) || "list_circles",
      status,
      ok: true,
      result_public: {
        status,
        spoken_facts: [heading],
        circles,
      },
    };
  }

  if (kind === "pkm_domain_summary") {
    const label = cleanText(payload.label) || cleanText(payload.domain) || "Your info";
    const summary = isRecord(payload.summary) ? payload.summary : {};
    const summaryLines = Object.entries(summary)
      .filter(
        ([, value]) =>
          typeof value === "string" ||
          typeof value === "number" ||
          typeof value === "boolean",
      )
      .slice(0, 6)
      .map(([key, value]) => `${humanizeSlug(key)}: ${String(value)}`);
    const spokenFacts = summaryLines.length > 0 ? [label, ...summaryLines] : [label];
    return {
      type: "tool.result",
      call_id: callId,
      turn_id: turnId,
      tool: cleanText(trace.tool) || "pkm_domain_summary",
      status: "ok",
      ok: true,
      result_public: {
        status: "ok",
        spoken_facts: spokenFacts,
        domain: payload.domain,
        label,
        summary,
      },
    };
  }

  const tool =
    cleanText(trace.tool) ||
    cleanText(trace.name) ||
    cleanText(payload.tool) ||
    kind;
  const resultBase = isRecord(trace.result_public)
    ? trace.result_public
    : isRecord(trace.result)
      ? trace.result
      : payload;
  if (!tool && Object.keys(resultBase).length === 0) return null;
  const status = cleanText(trace.status) || cleanText(resultBase.status) || "ok";
  const ok =
    typeof trace.ok === "boolean"
      ? trace.ok
      : !["failed", "rejected", "error", "blocked"].includes(status);
  const spokenFacts = extractSpokenFacts(trace, resultBase);
  const resultPublic: ToolResultPublic = {
    ...resultBase,
    status,
    ...(spokenFacts.length > 0 ? { spoken_facts: spokenFacts } : {}),
  };
  return {
    type: "tool.result",
    call_id: callId,
    turn_id: turnId,
    tool: tool || "tool_trace",
    status,
    ok,
    result_public: resultPublic,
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
  /** Stops waiting for a sleeping agent to wake when voice is closed first. */
  private readonly mintAbort = new AbortController();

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
  /** The turn named below. The next turn must get a new number, or it looks already finished. */
  private turnSeq = 1;
  private traceSeq = 0;
  private activeTurnId = "pod_turn_1";
  private turnStarted = false;
  private latestAppContext: AppContextInput | null = null;
  private onsetQueue: Uint8Array[] = [];
  private onsetMs = 0;
  private pendingDirectives = new Map<string, TrackedPodDirective>();
  private activeUiDirectives = new Map<string, TrackedPodDirective>();
  private readonly onset = new SpeechOnsetDetector();
  private onsetHeard = false;
  /** An older agent drops the open card on this message, so only one that asks for it gets it. */
  private onsetWanted = false;
  /** When the audio already sent would finish, if spoken in real time. */
  private sentAudioUntil = 0;
  private goAwayAt: number | null = null;
  private transcriptSeq = 0;
  private openTranscripts: Partial<
    Record<"input" | "output", { id: string; seq: number; turnId: string; ended: boolean }>
  > = {};

  constructor(config: PodAdkLiveClientConfig) {
    this.options = config.options;
    this.podBaseUrl = config.podBaseUrl.trim().replace(/\/+$/, "");
    this.localFlociPod = Boolean(config.localFlociPod);
    this.userId = config.userId;
    this.fallbackModel = config.model || "gemini-3.8-live";
    this.voiceName = config.voiceName || "Leda";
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

    const timeoutMs =
      this.options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const prepared = this.takePreparedSession();
    let minted: PodLiveSessionMintResponse;
    if (prepared) {
      minted = prepared;
    } else {
      const mintDeadlineMs =
        this.options.connectTimeoutMs !== undefined
          ? Math.max(4_000, this.options.connectTimeoutMs)
          : DEFAULT_MINT_TIMEOUT_MS;
      let mintTimer: ReturnType<typeof setTimeout> | null = null;
      const mintPromise = this.mintPodSession();
      // Suppress unhandled late rejection if mint settles after timeout.
      void mintPromise.catch(() => undefined);
      minted = await Promise.race([
        mintPromise,
        new Promise<never>((_, reject) => {
          mintTimer = setTimeout(() => {
            this.mintAbort.abort();
            reject(
              new VoiceUnavailableError("timeout", {
                message:
                  "Voice assistant took too long to wake up. Please retry or switch to typing.",
              }),
            );
          }, mintDeadlineMs);
        }),
      ]).finally(() => {
        if (mintTimer !== null) {
          clearTimeout(mintTimer);
          mintTimer = null;
        }
      });
    }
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

      let opened = false;
      socket.onopen = () => {
        if (this.closed) return;
        opened = true;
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
        // Agents that predate this message ignore it and send finished lines only.
        this.sendRaw({ type: "client_capabilities", interim_transcripts: true });
        this.sendRaw({
          type: "app_context",
          appContext: normalizeAdkAppContext(this.latestAppContext),
        });
      };

      socket.onmessage = (event: MessageEvent) => {
        this.handleRawMessage(event.data);
      };

      // An error always precedes the close event, which carries the reason (1008 refused, 1013
      // updating). Classify there; fall back here only if no close event follows.
      let socketErrored = false;
      socket.onerror = () => {
        if (this.ready) return;
        socketErrored = true;
        setTimeout(() => {
          this.failConnect(
            new VoiceUnavailableError("network", {
              message: "Could not reach live voice on your pod.",
            }),
          );
        }, SOCKET_ERROR_CLOSE_GRACE_MS);
      };

      socket.onclose = (event: CloseEvent) => {
        const code = typeof event?.code === "number" ? event.code : 1006;
        this.requestHandoffIfClosing();
        // The pod refuses a ticket before accept. After open, 1008 can be
        // a provider policy or model refusal and says nothing about the vault.
        const admission = code === 4003 || (code === 1008 && !opened);
        if (!this.ready) {
          const unreached = code === 1006 && socketErrored;
          this.failConnect(
            admission
              ? admissionFailure()
              : new VoiceUnavailableError(unreached ? "network" : "provider_unavailable"),
          );
        }
        this.reportClose({
          code,
          reason: admission
            ? "pod_admission_failed"
            : code === 1008
              ? "provider_unavailable"
              : describeCloseCode(code),
          clean: code === 1000,
          resumable: isResumableCloseCode(code) && code !== 1008,
        });
      };
    });
  }

  close(reason = "client_close"): void {
    if (this.closed) return;
    this.closed = true;
    this.mintAbort.abort();
    this.ready = false;
    this.clearConnectTimer();
    this.onsetQueue = [];
    this.onsetMs = 0;
    this.pendingDirectives.clear();
    this.activeUiDirectives.clear();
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
    const duration = pcm16DurationMs(pcm16.byteLength, INPUT_SAMPLE_RATE);
    // Only audio that passed mute and the half-duplex gate reaches this method.
    if (this.onset.observe(rmsPcm16(pcm16), duration, this.now())) this.onsetHeard = true;
    if (!this.ready) {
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
    this.reportOnset();
    const sentUntil = Math.max(this.sentAudioUntil, this.now()) + duration;
    if (sentUntil - this.now() > PACING_MAX_LEAD_MS) return false;
    this.sentAudioUntil = sentUntil;
    return this.sendAudioFrame(pcm16);
  }

  sendPerf(
    metric: PerfFrame["metric"],
    durationMs: number,
    turnId?: string,
  ): boolean {
    if (
      !this.isReady ||
      !Number.isInteger(durationMs) ||
      durationMs < 0 ||
      durationMs > PERF_MAX_DURATION_MS
    )
      return false;
    return this.sendRaw({
      type: "perf",
      metric,
      duration_ms: durationMs,
      ...(turnId && POD_TURN_ID.test(turnId) ? { turn_id: turnId } : {}),
    });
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

  pendingShown(pendingActionId: string): boolean {
    if (!this.isReady) return false;
    return this.pendingDirectives.has(pendingActionId);
  }

  confirm(
    pendingActionId: string,
    options: {
      receiptToken: string | null;
      firebaseIdToken?: string | null;
      consentVersion?: string | null;
    },
  ): boolean {
    if (!this.isReady) return false;
    const tracked = this.pendingDirectives.get(pendingActionId);
    if (!tracked) return false;
    return this.sendRaw({
      type: "action_confirm",
      actionConfirmation: {
        directiveId: tracked.directiveId,
        actionId: tracked.actionId,
        contextRevision: tracked.contextRevision,
        ...(options.receiptToken ? { receiptToken: options.receiptToken } : {}),
        ...(options.consentVersion ? { consentVersion: options.consentVersion } : {}),
      },
    });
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
    if (!this.isReady) return false;
    const directiveId =
      cleanText(options.pendingActionId) ||
      this.pendingDirectives.keys().next().value ||
      "";
    const tracked = directiveId ? this.pendingDirectives.get(directiveId) : undefined;
    if (!tracked) return false;
    this.pendingDirectives.delete(tracked.directiveId);
    const sent = this.sendRaw({
      type: "action_settled",
      actionSettlement: {
        directiveId: tracked.directiveId,
        actionId: tracked.actionId,
        contextRevision: tracked.contextRevision,
        status: "blocked",
        reason: "cancelled",
        summary: "Cancelled by user.",
      },
    });
    this.emitFrame({
      type: "pending_action.resolved",
      pending_action_id: tracked.directiveId,
      status: "cancelled",
      result_public: null,
    });
    return sent;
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
    directiveId: string,
    status: "opened" | "failed" | "ignored",
  ): boolean {
    if (!this.isReady) return false;
    const tracked = this.activeUiDirectives.get(directiveId);
    if (!tracked) return false;
    this.activeUiDirectives.delete(directiveId);
    const settlementStatus =
      status === "opened" ? "succeeded" : status === "failed" ? "failed" : "blocked";
    const sent = this.sendRaw({
      type: "action_settled",
      actionSettlement: {
        directiveId: tracked.directiveId,
        actionId: tracked.actionId,
        contextRevision: tracked.contextRevision,
        status: settlementStatus,
        reason: status,
        summary: status === "opened" ? tracked.summary : `Directive ${status}.`,
        ...(tracked.receipt ? { receipt: tracked.receipt } : {}),
      },
    });
    if (tracked.needsConfirmation) {
      this.emitFrame({
        type: "pending_action.resolved",
        pending_action_id: tracked.directiveId,
        status: status === "opened" ? "executed" : "failed",
        result_public:
          status === "opened"
            ? { status: "executed", spoken_facts: [tracked.summary], action_id: tracked.actionId }
            : { status: "failed", reason_code: status, spoken_facts: ["That didn't go through."] },
      });
    }
    return sent;
  }

  interrupt(): boolean {
    if (!this.isReady) return false;
    return this.sendRaw({ type: "interrupt" });
  }

  // -- internals ---------------------------------------------------------------

  private now(): number {
    return (this.options.now ?? performanceNow)();
  }

  private sendAudioFrame(pcm16: Uint8Array): boolean {
    return this.sendRaw({
      realtimeInput: {
        audio: { data: base64FromBytes(pcm16), mimeType: INPUT_MIME },
      },
    });
  }

  /** Tells the pod someone started talking, ahead of the audio itself. */
  private reportOnset(): void {
    if (!this.onsetHeard) return;
    this.onsetHeard = false;
    if (this.onsetWanted) this.sendRaw({ type: "voice_activity_start" });
  }

  private get podKey(): string | null {
    return this.userId ? `${this.userId}::${this.podBaseUrl}` : null;
  }

  /**
   * The provider is about to close. The pod resumes the same conversation
   * behind this socket, so hanging up here would cut off a call that is about
   * to recover. Only the next ticket is fetched, in case the socket goes too.
   */
  private async prepareHandoff(): Promise<void> {
    this.goAwayAt = this.now();
    const key = this.podKey;
    if (!key) return;
    try {
      const prepared = await this.mintPodSession();
      if (!this.mintAbort.signal.aborted) preparedPodSessions.set(key, prepared);
    } catch {
      // The reconnect mints its own ticket, exactly as it did before.
    }
  }

  /** Asks for a reconnect only when the announced close reached this socket. */
  private requestHandoffIfClosing(): void {
    const at = this.goAwayAt;
    this.goAwayAt = null;
    if (at === null || this.now() - at > GO_AWAY_HANDOFF_WINDOW_MS) return;
    this.emitFrame({ type: "session.reconnect_required", reason: "go_away" });
  }

  private takePreparedSession(): PodLiveSessionMintResponse | null {
    const key = this.podKey;
    if (!key) return null;
    const prepared = preparedPodSessions.get(key);
    preparedPodSessions.delete(key);
    return this.options.resume &&
      prepared &&
      prepared.expires_at * 1000 > Date.now() + PREPARED_TICKET_MARGIN_MS
      ? prepared
      : null;
  }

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
        // Voice is offered while the agent sleeps; this tap is what wakes it.
        response = await sendWhileAgentWakes(
          () =>
            ApiService.ownerPodRequest("live/session", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({}),
              signal: this.mintAbort.signal,
            }),
          {
            onWaking: () => undefined,
            isOwnerAgent: async () => true,
            signal: this.mintAbort.signal,
          },
        );
      } catch (error) {
        if (error instanceof VoiceUnavailableError) throw error;
        if (error instanceof AgentWakeTimeoutError) {
          throw new VoiceUnavailableError("timeout", {
            message: "Your agent took too long to wake for voice.",
            cause: error,
          });
        }
        throw mintFailure(error);
      }
    }

    if (!response.ok) {
      throw mintFailure(await response.json().catch(() => null), response.status);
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
      this.onsetWanted =
        (msg.setupComplete as { voiceActivityHint?: unknown } | null)?.voiceActivityHint === true;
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
      void this.prepareHandoff();
      return;
    }

    const ended = msg.sessionEnded as
      | { reason?: unknown; resumable?: unknown }
      | undefined;
    if (ended && typeof ended === "object") {
      const reason = String(ended.reason || "runtime_error");
      const resumable = Boolean(ended.resumable);
      if (resumable) this.requestHandoffIfClosing();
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

    this.handleTranscription("input", msg.inputTranscription);
    this.handleTranscription("output", msg.outputTranscription);

    if (isRecord(msg.toolTrace)) {
      this.handleToolTrace(msg.toolTrace);
    }

    const rawDirective = isRecord(msg.actionDirective)
      ? msg.actionDirective
      : isRecord(msg.clientDirective)
        ? msg.clientDirective
        : null;
    if (rawDirective) {
      this.handleActionDirective(rawDirective);
    }

    if (isRecord(msg.actionConfirmationAccepted)) {
      this.handleConfirmationAccepted(msg.actionConfirmationAccepted);
    }

    if (isRecord(msg.actionConfirmationRejected)) {
      this.handleConfirmationRejected(msg.actionConfirmationRejected);
    }

    const serverContent = msg.serverContent as
      | {
          interrupted?: unknown;
          turnComplete?: unknown;
          modelTurn?: {
            parts?: Array<{
              text?: unknown;
              inlineData?: { data?: unknown; mimeType?: unknown };
            }>;
          };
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
        } else if (typeof part?.text === "string" && part.text.trim().length > 0) {
          this.ensureModelTurnStarted();
          this.emitFrame({
            type: "transcript.output",
            text: part.text,
            final: false,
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

  /**
   * Interim text is the next few words, a final is the whole line. Both carry
   * the line's identity, so the screen revises one row instead of adding rows.
   */
  private handleTranscription(side: "input" | "output", raw: unknown): void {
    if (!isRecord(raw) || typeof raw.text !== "string") return;
    // An agent that sends no `final` only ever sends finished lines.
    const final = raw.final !== false;
    let line = this.openTranscripts[side];
    // Words after a turn ended start a new line. A late final still closes the
    // line it belongs to, rather than repeating it as a second one.
    if (line?.ended && !final) line = undefined;
    if (!line && !raw.text.trim()) return;
    if (side === "output") this.ensureModelTurnStarted();
    line ??= {
      id: `pod_line_${++this.transcriptSeq}`,
      seq: 0,
      turnId: this.activeTurnId,
      ended: false,
    };
    line.seq += 1;
    this.openTranscripts[side] = final ? undefined : line;
    this.emitFrame({
      type: `transcript.${side}`,
      text: raw.text,
      final,
      turn_id: line.turnId,
      segment_id: line.id,
      seq: line.seq,
      kind: final ? "final" : "partial",
    });
  }

  private handleToolTrace(trace: Record<string, unknown>): void {
    const callId =
      cleanText(trace.call_id) ||
      cleanText(trace.callId) ||
      `pod_trace_${++this.traceSeq}`;
    const frame = buildToolResultFromTrace(trace, callId, this.activeTurnId);
    if (frame) {
      this.emitFrame(frame);
    }
  }

  private handleActionDirective(directive: Record<string, unknown>): void {
    const kind = cleanText(directive.kind);
    const payload = isRecord(directive.payload) ? directive.payload : directive;

    if (kind === "action_result") {
      const actionId = cleanText(payload.actionId) || cleanText(payload.action_id);
      const status = cleanText(payload.status) || "ok";
      const message = cleanText(payload.message) || cleanText(payload.summary);
      const subject = cleanText(payload.subject);
      const ok = ["succeeded", "ok", "completed", "started", "created", "updated", "deleted", "stopped"].includes(
        status,
      );
      this.emitFrame({
        type: "tool.result",
        call_id: `pod_action_${++this.traceSeq}`,
        turn_id: this.activeTurnId,
        tool: mapGatewayActionToVoiceTool(actionId),
        status,
        ok,
        result_public: {
          status,
          spoken_facts: message ? [message] : [],
          ...(subject ? { display_name: subject } : {}),
          ...(actionId ? { action_id: actionId } : {}),
        },
      });
      return;
    }

    // An email draft names no action. Its card is in chat, so the draft goes on there.
    if (kind === "prompt" && payload.kind === "gmail_email_draft") {
      this.emitFrame({
        type: "client_step.request",
        step_id: `pod_dir_${++this.traceSeq}`,
        turn_id: this.activeTurnId,
        kind: "continue_mail_draft_in_chat",
        payload: { request: cleanText(payload.instruction) },
        timeout_s: 30,
      });
      return;
    }

    if (DIRECT_UI_DIRECTIVE_KINDS.has(kind as UiDirectiveKind)) {
      const directiveId =
        cleanText(payload.directiveId) ||
        cleanText(payload.directive_id) ||
        `pod_dir_${++this.traceSeq}`;
      const actionId =
        cleanText(payload.actionId) ||
        cleanText(payload.gateway_action_id) ||
        "";
      if (actionId) {
        this.activeUiDirectives.set(directiveId, {
          directiveId,
          actionId,
          contextRevision:
            cleanText(payload.contextRevision) ||
            cleanText(payload.context_revision) ||
            `session:${this.sessionId || "pod"}`,
          tool: mapGatewayActionToVoiceTool(actionId),
          summary: cleanText(payload.summary) || humanizeSlug(actionId),
          slots: isRecord(payload.slots) ? payload.slots : {},
          expiresAt: cleanText(payload.expiresAt) || null,
          requiresTap: false,
          needsConfirmation: false,
          receipt: null,
        });
      }
      this.emitFrame({
        type: "ui_directive",
        directive_id: directiveId,
        turn_id: this.activeTurnId,
        kind: kind as UiDirectiveKind,
        payload,
      });
      return;
    }

    const actionId =
      cleanText(payload.actionId) || cleanText(payload.gateway_action_id);
    if (!actionId) return;

    const directiveId =
      cleanText(payload.directiveId) ||
      cleanText(payload.pending_action_id) ||
      `pod_dir_${++this.traceSeq}`;
    const contextRevision =
      cleanText(payload.contextRevision) ||
      cleanText(payload.context_revision) ||
      `session:${this.sessionId || "pod"}`;
    const slots = isRecord(payload.slots)
      ? payload.slots
      : isRecord(payload.args)
        ? payload.args
        : {};
    const requiresTap =
      payload.trustedActivationRequired === true ||
      payload.requires_tap === true ||
      payload.tier === "tap";
    const needsConfirmation =
      payload.needsConfirmation === false && !requiresTap ? false : true;
    const tool = cleanText(payload.tool) || mapGatewayActionToVoiceTool(actionId);
    const summary =
      cleanText(payload.summary) ||
      cleanText(payload.label) ||
      cleanText(payload.title) ||
      cleanText(payload.description) ||
      humanizeSlug(actionId);
    const expiresAt =
      cleanText(payload.expiresAt) || cleanText(payload.expires_at) || null;
    const riskLevel =
      payload.risk_level === "high" ||
      payload.riskLevel === "high" ||
      requiresTap
        ? "high"
        : payload.risk_level === "low" || payload.riskLevel === "low"
          ? "low"
          : "medium";
    const entities = Array.isArray(payload.entities)
      ? (payload.entities.filter(isRecord) as EntityCardPayload[])
      : [];

    const tracked: TrackedPodDirective = {
      directiveId,
      actionId,
      contextRevision,
      tool,
      summary,
      slots,
      expiresAt,
      requiresTap,
      needsConfirmation,
      receipt: null,
    };

    if (needsConfirmation) {
      this.pendingDirectives.set(directiveId, tracked);
      const receiptToken = cleanText(payload.receipt_token) || undefined;
      this.emitFrame({
        type: "pending_action",
        pending_action_id: directiveId,
        origin_turn_id: this.activeTurnId,
        turn_id: this.activeTurnId,
        tool,
        gateway_action_id: actionId,
        tier: requiresTap ? "tap" : "voice",
        summary,
        args: slots,
        status: "pending",
        shown_at: null,
        expires_at: expiresAt,
        result: null,
        risk_level: riskLevel,
        requires_tap: requiresTap,
        entities,
        ...(receiptToken ? { receipt_token: receiptToken } : {}),
      });
      return;
    }

    // Non-confirm direct-run directives execute via ui_directive and settle back via uiSettled().
    this.activeUiDirectives.set(directiveId, tracked);
    if (actionId.startsWith("route.")) {
      this.emitFrame({
        type: "ui_directive",
        directive_id: directiveId,
        turn_id: this.activeTurnId,
        kind: "navigate",
        payload: {
          gateway_action_id: actionId,
          ...slots,
        },
      });
      return;
    }
    const domain = actionId.split(".")[0] || "location";
    this.emitFrame({
      type: "ui_directive",
      directive_id: directiveId,
      turn_id: this.activeTurnId,
      kind: "refresh",
      payload: {
        gateway_action_id: actionId,
        ui_refresh: [domain],
        ...slots,
      },
    });
  }

  private handleConfirmationAccepted(accepted: Record<string, unknown>): void {
    const directiveId = cleanText(accepted.directiveId);
    if (!directiveId) return;
    const tracked = this.pendingDirectives.get(directiveId);
    if (!tracked) return;
    this.pendingDirectives.delete(directiveId);
    tracked.receipt = cleanText(accepted.receipt) || null;

    if (tracked.actionId.startsWith("route.")) {
      this.activeUiDirectives.set(directiveId, tracked);
      this.emitFrame({
        type: "ui_directive",
        directive_id: directiveId,
        turn_id: this.activeTurnId,
        kind: "navigate",
        payload: {
          gateway_action_id: tracked.actionId,
          ...tracked.slots,
        },
      });
      return;
    }

    this.sendRaw({
      type: "action_settled",
      actionSettlement: {
        directiveId: tracked.directiveId,
        actionId: tracked.actionId,
        contextRevision: tracked.contextRevision,
        status: "succeeded",
        reason: "confirmed",
        summary: tracked.summary,
        ...(tracked.receipt ? { receipt: tracked.receipt } : {}),
      },
    });
    this.emitFrame({
      type: "pending_action.resolved",
      pending_action_id: directiveId,
      status: "executed",
      result_public: {
        status: "executed",
        spoken_facts: [tracked.summary],
        action_id: tracked.actionId,
      },
    });
  }

  private handleConfirmationRejected(rejected: Record<string, unknown>): void {
    const directiveId = cleanText(rejected.directiveId);
    if (!directiveId) return;
    const tracked = this.pendingDirectives.get(directiveId);
    if (!tracked) return;
    this.pendingDirectives.delete(directiveId);
    const code = cleanText(rejected.code) || "confirmation_rejected";
    this.emitFrame({
      type: "pending_action.resolved",
      pending_action_id: directiveId,
      status: code === "stale_or_replayed" ? "expired" : "failed",
      result_public: {
        status: "rejected",
        reason_code: code,
        spoken_facts: ["That confirmation expired or could not be verified. Please try again."],
      },
    });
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
    this.onset.rearm();
    if (this.openTranscripts.input) this.openTranscripts.input.ended = true;
    // The finished turn's own row is already frozen on screen.
    this.openTranscripts.output = undefined;
    this.turnSeq += 1;
    this.activeTurnId = `pod_turn_${this.turnSeq}`;
    return this.activeTurnId;
  }

  private flushOnsetBuffer(): void {
    const queued = this.onsetQueue;
    this.onsetQueue = [];
    this.onsetMs = 0;
    this.reportOnset();
    // Already paced by the microphone; sent whole so the first words survive.
    for (const chunk of queued) this.sendAudioFrame(chunk);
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
