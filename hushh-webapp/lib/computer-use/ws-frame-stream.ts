// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

import type {
  BrowserTabInfo,
  ComputerUseBinding,
  ComputerUseFrame,
  ComputerUsePauseReason,
} from "./contracts";

export interface BrowserStreamMetaEvent {
  type: "frame_meta" | "snapshot" | "keepalive";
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
export async function streamBrowserFramesOverWebSocket(params: {
  wsUrl: string;
  token: string;
  binding: ComputerUseBinding;
  signal: AbortSignal;
  onFrame: (frame: ComputerUseFrame, meta: BrowserStreamMetaEvent) => void;
  onMeta?: (meta: BrowserStreamMetaEvent) => void;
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
    let ws: WebSocket;
    try {
      ws = new Ctor(params.wsUrl);
    } catch {
      resolve(false);
      return;
    }
    ws.binaryType = "arraybuffer";

    const finish = (hadFrames: boolean) => {
      if (settled) return;
      settled = true;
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
          } else if (parsed?.type === "snapshot") {
            params.onMeta?.(parsed);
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
        const width = typeof meta.width === "number" ? meta.width : 0;
        const height = typeof meta.height === "number" ? meta.height : 0;
        const controlEpoch = typeof meta.control_epoch === "number" ? meta.control_epoch : 0;
        const sequence = typeof meta.sequence === "number" ? meta.sequence : -1;
        if (
          png.byteLength >= 8 &&
          png.byteLength <= 4 * 1024 * 1024 &&
          width >= 320 &&
          width <= 1920 &&
          height >= 240 &&
          height <= 1080 &&
          controlEpoch >= 1 &&
          sequence >= 0
        ) {
          receivedFrame = true;
          params.onFrame(
            {
              binding: params.binding,
              controlEpoch,
              sequence,
              width,
              height,
              png,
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
