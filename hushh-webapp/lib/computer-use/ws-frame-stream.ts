// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

import type {
  BrowserCursorKind,
  BrowserFocusedInput,
  BrowserInteractiveRegion,
  BrowserTabInfo,
  ComputerUseBinding,
  ComputerUseFrame,
  ComputerUsePauseReason,
} from "./contracts";

export interface BrowserStreamMetaEvent {
  type: "frame_meta" | "snapshot" | "cursor_meta" | "input_ack" | "input_err" | "keepalive";
  mime?: "image/png" | "image/jpeg";
  screencast_seq?: number;
  sequence?: number;
  next_sequence?: number;
  revision?: number;
  width?: number;
  height?: number;
  control_epoch?: number;
  control_owner?: "agent" | "owner" | "stopped" | "uncertain";
  phase?: string;
  pause_reason?: ComputerUsePauseReason | null;
  url?: string;
  tabs?: Array<{ tab_id: string; url: string; title: string; active: boolean }>;
  cursor?: BrowserCursorKind;
  focused_input?: BrowserFocusedInput | null;
  interactive_regions?: Array<{
    x: number;
    y: number;
    width: number;
    height: number;
    cursor: string;
    input_kind?: string | null;
  }>;
  req_id?: string;
  snapshot?: unknown;
  code?: string;
}

export const PAUSE_REASON_COPY: Record<
  ComputerUsePauseReason,
  { title: string; detail: string }
> = {
  captcha_challenge: {
    title: "Human verification required",
    detail:
      "Complete the verification check directly inside the live preview, then tap Release control so One can continue.",
  },
  mfa_required: {
    title: "Two-factor verification required",
    detail:
      "Enter your one-time security code directly in the preview. Codes are never stored in chat history.",
  },
  login_required: {
    title: "Sign in to continue",
    detail:
      "Sign in directly inside the preview (or use an approved saved login), then tap Release control.",
  },
  payment_confirmation: {
    title: "Confirm payment yourself",
    detail:
      "Review totals and complete checkout directly in the preview. One never submits payments without you.",
  },
  irreversible_action: {
    title: "Confirm irreversible action",
    detail:
      "Review and complete this high-impact action directly in the preview before handing control back.",
  },
  owner_requested: {
    title: "You are in control",
    detail:
      "Click, type, scroll, or switch tabs directly in the preview. Tap Release control when One should take over.",
  },
  review_required: {
    title: "Approval needed",
    detail: "Review the pending website action before One proceeds.",
  },
};

const VALID_PAUSE_REASONS = new Set<string>(Object.keys(PAUSE_REASON_COPY));

export function isComputerUsePauseReason(value: unknown): value is ComputerUsePauseReason {
  return typeof value === "string" && VALID_PAUSE_REASONS.has(value);
}

export function normalizeStreamTabs(
  raw: BrowserStreamMetaEvent["tabs"],
): BrowserTabInfo[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .filter(
      (item) =>
        item &&
        typeof item.tab_id === "string" &&
        /^tab_[0-9]+$/.test(item.tab_id) &&
        typeof item.url === "string" &&
        typeof item.title === "string" &&
        typeof item.active === "boolean",
    )
    .slice(0, 6)
    .map((item) => ({
      tabId: item.tab_id,
      url: item.url,
      title: item.title,
      active: item.active,
    }));
}

/**
 * Consume the binary PNG + JSON metadata WebSocket pushed by
 * `WS /api/one/pod/browser/tasks/{task_id}/stream`.
 *
 * Returns `true` if the stream yielded at least one live frame before closing,
 * or `false` if WebSocket upgrade failed immediately so the caller falls back
 * seamlessly to HTTP `/frame` polling with exponential backoff.
 */
const VALID_CURSORS = new Set<BrowserCursorKind>([
  "default",
  "pointer",
  "text",
  "not-allowed",
  "grab",
]);

export function normalizeStreamCursor(raw: unknown): BrowserCursorKind | undefined {
  return typeof raw === "string" && VALID_CURSORS.has(raw as BrowserCursorKind)
    ? (raw as BrowserCursorKind)
    : undefined;
}

export function normalizeStreamFocusedInput(
  raw: unknown,
): BrowserFocusedInput | null | undefined {
  if (raw === null) return null;
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const kind = obj.kind;
  if (
    typeof obj.x !== "number" ||
    typeof obj.y !== "number" ||
    typeof obj.width !== "number" ||
    typeof obj.height !== "number" ||
    !["text", "password", "textarea", "search"].includes(String(kind))
  ) {
    return undefined;
  }
  return {
    x: Math.max(0, Math.min(1920, Math.round(obj.x))),
    y: Math.max(0, Math.min(1080, Math.round(obj.y))),
    width: Math.max(1, Math.min(1920, Math.round(obj.width))),
    height: Math.max(1, Math.min(1080, Math.round(obj.height))),
    kind: kind as BrowserFocusedInput["kind"],
  };
}

export function normalizeStreamInteractiveRegions(
  raw: unknown,
): BrowserInteractiveRegion[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: BrowserInteractiveRegion[] = [];
  for (const item of raw.slice(0, 64)) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    if (
      typeof obj.x !== "number" ||
      typeof obj.y !== "number" ||
      typeof obj.width !== "number" ||
      typeof obj.height !== "number" ||
      !["text", "pointer", "not-allowed", "grab"].includes(String(obj.cursor))
    ) {
      continue;
    }
    const rawKind = obj.input_kind;
    const inputKind =
      rawKind != null && ["text", "password", "textarea", "search"].includes(String(rawKind))
        ? (String(rawKind) as NonNullable<BrowserInteractiveRegion["inputKind"]>)
        : null;
    out.push({
      x: Math.max(0, Math.min(1920, Math.round(obj.x))),
      y: Math.max(0, Math.min(1080, Math.round(obj.y))),
      width: Math.max(1, Math.min(1920, Math.round(obj.width))),
      height: Math.max(1, Math.min(1080, Math.round(obj.height))),
      cursor: obj.cursor as BrowserInteractiveRegion["cursor"],
      ...(inputKind ? { inputKind } : {}),
    });
  }
  return out;
}

export type BrowserWsInputSender = (
  action: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<unknown>;

export async function streamBrowserFramesOverWebSocket(params: {
  wsUrl: string;
  token: string;
  binding: ComputerUseBinding;
  signal: AbortSignal;
  onFrame: (frame: ComputerUseFrame, meta: BrowserStreamMetaEvent) => void;
  onMeta?: (meta: BrowserStreamMetaEvent) => void;
  onHoverSender?: (sender: ((x: number, y: number) => void) | null) => void;
  onInputSender?: (sender: BrowserWsInputSender | null) => void;
  connectTimeoutMs?: number;
  WebSocketCtor?: typeof WebSocket;
}): Promise<boolean> {
  const Ctor =
    params.WebSocketCtor ??
    (typeof WebSocket !== "undefined" ? WebSocket : undefined);
  if (!Ctor || params.signal.aborted) return false;

  return new Promise<boolean>((resolve) => {
    let settled = false;
    let receivedFrame = false;
    let pendingMeta: BrowserStreamMetaEvent | null = null;
    let nextInputReqSeq = 1;
    const pendingInputs = new Map<
      string,
      {
        resolve: (snap: unknown) => void;
        reject: (err: Error) => void;
        cleanup: () => void;
      }
    >();
    let ws: WebSocket;
    try {
      ws = new Ctor(params.wsUrl);
    } catch {
      resolve(false);
      return;
    }
    ws.binaryType = "arraybuffer";

    const rejectPendingInputs = (reason: string) => {
      for (const [, entry] of pendingInputs) {
        entry.cleanup();
        entry.reject(new Error(reason));
      }
      pendingInputs.clear();
    };

    const finish = (hadFrames: boolean) => {
      if (settled) return;
      settled = true;
      params.onHoverSender?.(null);
      params.onInputSender?.(null);
      rejectPendingInputs("BROWSER_WS_CLOSED");
      clearTimeout(connectTimer);
      params.signal.removeEventListener("abort", onAbort);
      try {
        if (ws.readyState === 0 || ws.readyState === 1) ws.close(1000);
      } catch {
        // Ignore close races during teardown.
      }
      resolve(hadFrames);
    };

    const onAbort = () => finish(receivedFrame);
    params.signal.addEventListener("abort", onAbort, { once: true });

    const connectTimer = setTimeout(() => {
      finish(receivedFrame);
    }, params.connectTimeoutMs ?? 6_000);

    ws.onopen = () => {
      clearTimeout(connectTimer);
      try {
        ws.send(
          JSON.stringify({
            type: "auth",
            token: params.token,
            incarnation: params.binding.incarnation,
          }),
        );
        params.onHoverSender?.((x: number, y: number) => {
          if (ws.readyState !== 1) return;
          try {
            ws.send(
              JSON.stringify({
                type: "hover",
                x: Math.max(0, Math.min(1919, Math.round(x))),
                y: Math.max(0, Math.min(1079, Math.round(y))),
              }),
            );
          } catch {
            // Ignore transient socket close during hover probe.
          }
        });
        params.onInputSender?.((action: Record<string, unknown>, signal: AbortSignal) => {
          if (ws.readyState !== 1 || signal.aborted) {
            return Promise.reject(new Error("BROWSER_WS_UNAVAILABLE"));
          }
          const reqId = `in_${nextInputReqSeq++}`;
          return new Promise<unknown>((resInput, rejInput) => {
            const onCancel = () => {
              const found = pendingInputs.get(reqId);
              if (!found) return;
              pendingInputs.delete(reqId);
              found.cleanup();
              rejInput(new Error("BROWSER_REQUEST_CANCELLED"));
            };
            const timer = setTimeout(() => {
              const found = pendingInputs.get(reqId);
              if (!found) return;
              pendingInputs.delete(reqId);
              found.cleanup();
              rejInput(new Error("BROWSER_WS_INPUT_TIMEOUT"));
            }, 8_000);
            const cleanup = () => {
              clearTimeout(timer);
              signal.removeEventListener("abort", onCancel);
            };
            signal.addEventListener("abort", onCancel, { once: true });
            pendingInputs.set(reqId, { resolve: resInput, reject: rejInput, cleanup });
            try {
              ws.send(JSON.stringify({ type: "input", req_id: reqId, action }));
            } catch {
              pendingInputs.delete(reqId);
              cleanup();
              rejInput(new Error("BROWSER_WS_UNAVAILABLE"));
            }
          });
        });
      } catch {
        finish(false);
      }
    };

    ws.onmessage = (event: MessageEvent) => {
      if (params.signal.aborted) {
        finish(receivedFrame);
        return;
      }
      if (typeof event.data === "string") {
        try {
          const parsed = JSON.parse(event.data) as BrowserStreamMetaEvent;
          if (parsed?.type === "frame_meta") {
            pendingMeta = parsed;
            params.onMeta?.(parsed);
          } else if (parsed?.type === "snapshot" || parsed?.type === "cursor_meta") {
            params.onMeta?.(parsed);
          } else if (parsed?.type === "input_ack" && typeof parsed.req_id === "string") {
            const found = pendingInputs.get(parsed.req_id);
            if (found) {
              pendingInputs.delete(parsed.req_id);
              found.cleanup();
              found.resolve(parsed.snapshot);
            }
          } else if (parsed?.type === "input_err" && typeof parsed.req_id === "string") {
            const found = pendingInputs.get(parsed.req_id);
            if (found) {
              pendingInputs.delete(parsed.req_id);
              found.cleanup();
              found.reject(new Error(typeof parsed.code === "string" ? parsed.code : "BROWSER_INPUT_REFUSED"));
            }
          }
        } catch {
          // Ignore malformed keepalive frames.
        }
        return;
      }
      if (event.data instanceof ArrayBuffer && pendingMeta) {
        const meta = pendingMeta;
        pendingMeta = null;
        const png = new Uint8Array(event.data);
        const mimeType = meta.mime === "image/jpeg" ? "image/jpeg" : "image/png";
        const screencastSeq =
          typeof meta.screencast_seq === "number" && meta.screencast_seq > 0
            ? Math.floor(meta.screencast_seq)
            : undefined;
        const width = typeof meta.width === "number" ? meta.width : 0;
        const height = typeof meta.height === "number" ? meta.height : 0;
        const controlEpoch = typeof meta.control_epoch === "number" ? meta.control_epoch : 0;
        const sequence = typeof meta.sequence === "number" ? meta.sequence : -1;
        if (
          png.byteLength >= 4 &&
          png.byteLength <= 4 * 1024 * 1024 &&
          width >= 320 &&
          width <= 1920 &&
          height >= 240 &&
          height <= 1080 &&
          controlEpoch >= 1 &&
          sequence >= 0
        ) {
          receivedFrame = true;
          const cursor = normalizeStreamCursor(meta.cursor);
          const focusedInput = normalizeStreamFocusedInput(meta.focused_input);
          const interactiveRegions = normalizeStreamInteractiveRegions(meta.interactive_regions);
          params.onFrame(
            {
              binding: params.binding,
              controlEpoch,
              sequence,
              ...(screencastSeq !== undefined ? { screencastSeq } : {}),
              mimeType,
              width,
              height,
              png,
              ...(cursor ? { cursor } : {}),
              ...(focusedInput !== undefined ? { focusedInput } : {}),
              ...(interactiveRegions !== undefined ? { interactiveRegions } : {}),
            },
            meta,
          );
        }
      }
    };

    ws.onerror = () => finish(receivedFrame);
    ws.onclose = () => finish(receivedFrame);
  });
}
