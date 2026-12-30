import { NextRequest } from "next/server";

export const dynamic = "force-dynamic";

import { getPythonApiUrl } from "@/app/api/_utils/backend";
import { fetchRepeatableRead } from "@/app/api/_utils/repeatable-read";
import { ONE_CHAT_KEY_HEADER } from "@/lib/vault/one-chat-key";
import {
  createUpstreamHeaders,
  resolveRequestId,
  withRequestIdJson,
} from "@/app/api/_utils/request-id";
import { PORTFOLIO_REVIEW_UPSTREAM_TIMEOUT_MS, resolveSlowRequestTimeoutMs } from "@/lib/utils/request-timeouts";

const ONE_API_TIMEOUT_MS = resolveSlowRequestTimeoutMs(45_000, {
  developmentFloorMs: 45_000,
  overrideEnvKey: "HUSHH_ONE_API_TIMEOUT_MS",
});
// One rung above the hub proxy's 160 s (`pod_relay._TURN_TIMEOUT_SECONDS`), which
// sits above the pod route's 155 s typed 504. A Puppy turn on a cold local model can
// legitimately run past two minutes; the ladder is pinned in
// consent-protocol/tests/test_timeout_ladder.py.
const ONE_TURN_TIMEOUT_MS = resolveSlowRequestTimeoutMs(165_000, {
  developmentFloorMs: 165_000,
  overrideEnvKey: "HUSHH_ONE_TURN_TIMEOUT_MS",
});
const ONE_EMAIL_DRAFT_TIMEOUT_MS = resolveSlowRequestTimeoutMs(75_000, {
  developmentFloorMs: 75_000,
  overrideEnvKey: "HUSHH_ONE_EMAIL_DRAFT_TIMEOUT_MS",
});
// A Location proposal can require more than one model turn to resolve a
// person or circle. Keep this above the command brain's bounded assessment.
const ONE_LOCATION_PROPOSAL_TIMEOUT_MS = 140_000;
// The Mail brief reads the mailbox and then asks the model once. The backend
// ends it at 50 s, so this sits just above that and under the screen's own 60 s
// abort: under the blanket 45 s the proxy cut off a 46 s answer (UAT, Nov 26) and
// the owner saw a gateway 504 for a call the backend completed a moment later.
const ONE_MAIL_BRIEF_TIMEOUT_MS = 58_000;
// A KYC Inbox scan can classify up to 30 messages and safely replay a
// side-effect-free model turn after a transient provider failure. It must be
// allowed to return its persisted partial/full result instead of being cut off
// by the generic One API deadline.
const ONE_KYC_SCAN_TIMEOUT_MS = resolveSlowRequestTimeoutMs(90_000, {
  developmentFloorMs: 90_000,
  overrideEnvKey: "HUSHH_ONE_KYC_SCAN_TIMEOUT_MS",
});
const ONE_STREAM_TIMEOUT_MS = resolveSlowRequestTimeoutMs(285_000, {
  developmentFloorMs: 285_000,
  overrideEnvKey: "HUSHH_ONE_STREAM_TIMEOUT_MS",
});

// Page-load reads checked to be safe to run twice at once. Location state also
// retires expired rows, but each row is locked and changes only while active.
const REPEATABLE_READS = new Set([
  "location/state",
  "location/circles",
  "connections/requests",
  "feed/unread-count",
]);

const CIRCLE_CHAT_MAX_REQUEST_BYTES = 9_000_000;
const DIRECT_MESSAGE_MAX_REQUEST_BYTES = 7_054_508;
const SHARED_CIPHER_MAX_REQUEST_BYTES = 26_345_472; // 25 MB + 128 KB overhead
// Match booking_action in api/routes/one/calendar_booking_links.py before buffering any guest request.
const PUBLIC_BOOKING_MAX_REQUEST_BYTES = 24_000;

async function readBoundedBinaryBody(
  request: NextRequest,
  maximum: number,
): Promise<Uint8Array> {
  const declared = request.headers.get("content-length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > maximum)) {
    throw new RangeError("Encrypted payload exceeds the 25 MB maximum size.");
  }
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    void reader.cancel();
  }, 60_000);
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maximum) {
        throw new RangeError("Encrypted payload exceeds the 25 MB maximum size.");
      }
      chunks.push(chunk.value);
    }
    if (timedOut) {
      throw new DOMException("Encrypted upload timed out", "TimeoutError");
    }
    const out = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  } finally {
    clearTimeout(timeout);
    await reader.cancel();
    reader.releaseLock();
  }
}
async function readCircleChatBody(
  request: NextRequest,
  maximum = CIRCLE_CHAT_MAX_REQUEST_BYTES,
): Promise<string> {
  const declared = request.headers.get("content-length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > maximum)) {
    throw new RangeError("Chat request is too large");
  }
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    void reader.cancel();
  }, 30_000);
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maximum) throw new RangeError("Chat request is too large");
      chunks.push(chunk.value);
    }
    if (timedOut)
      throw new DOMException("Chat request timed out", "TimeoutError");
    const body = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(body);
  } finally {
    clearTimeout(timeout);
    await reader.cancel();
    reader.releaseLock();
  }
}

function privateResponseHeaders(upstream?: Response): Headers {
  const headers = new Headers({
    "Cache-Control": "private, no-store",
    Pragma: "no-cache",
  });
  if (!upstream) return headers;
  const retryAfter = upstream.headers.get("retry-after");
  if (retryAfter) headers.set("Retry-After", retryAfter);
  const pwmUsage = upstream.headers.get("x-hussh-pwm-usage");
  if (pwmUsage) headers.set("X-Hussh-PWM-Usage", pwmUsage);
  return headers;
}

function isUpstreamTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const causeCode =
    typeof (error as Error & { cause?: { code?: unknown } }).cause?.code ===
    "string"
      ? (error as Error & { cause: { code: string } }).cause.code
      : "";
  const message = error.message.toLowerCase();
  return (
    error.name === "TimeoutError" ||
    message.includes("timeout") ||
    message.includes("timed out") ||
    causeCode === "UND_ERR_HEADERS_TIMEOUT"
  );
}

/**
 * Per-path upstream timeout. `null` means "no proxy-imposed deadline": the
 * upstream fetch carries only the caller's own abort signal.
 *
 * The lifecycle stream MUST be null. Its segments are ~40s of held-open SSE,
 * and the previous blanket `AbortSignal.timeout(45_000)` was a live landmine
 * for any stream on this proxy: the passthrough branch below hands
 * `response.body` to the client with headers already flushed, so when the
 * timeout fired mid-body the catch could not run -- the client saw HTTP 200,
 * `text/event-stream`, some frames, then a reset, indistinguishable from a
 * clean close. Segmentation makes that survivable; this makes it not happen.
 *
 * Resolution is per-path, NOT via HUSHH_ONE_API_TIMEOUT_MS: that override is
 * read once at module scope and would unbound every JSON route on this proxy
 * at once, which is precisely the blanket behavior being retired.
 */
function resolveOneUpstreamTimeoutMs(
  path: string,
  acceptHeader: string | null,
): number | null {
  if (path === "world-model/source-reviews") return 170_000;
  if (path === "finance/advisor-reviews/portfolio-analysis") return PORTFOLIO_REVIEW_UPSTREAM_TIMEOUT_MS;
  if (path === "agent-chat/proposals") return ONE_LOCATION_PROPOSAL_TIMEOUT_MS;
  if (path === "mail/overview/brief") return ONE_MAIL_BRIEF_TIMEOUT_MS;
  if (path === "pod/lifecycle/stream") {
    return null;
  }
  // Agent chat is an SSE connection. An AbortSignal.timeout stays attached to
  // the response body after fetch resolves, so it would cut off a valid
  // response mid-stream even while the backend is still sending keep-alives.
  // Let the browser disconnect signal own that stream's lifetime instead
  // (ported from main, 701a370d4).
  if (path === "agent-chat" || path === "pod/agent-chat") {
    return null;
  }
  // The one-click cloud completion legitimately runs long: create project,
  // link billing, enable ten APIs, apply IAM, then wait for Google to settle
  // the fresh grant (the backend bounds that wait at 45s from ITS start).
  // Under the blanket 45s this proxy abandoned the call at the same instant
  // the backend emitted its typed "press Continue again" refusal, so the
  // browser showed a generic failure for a call that usually succeeds moments
  // later (audit finding, 2026-08-21). 55s keeps the whole chain inside the
  // web client's own 60s abort while letting the backend's answer arrive.
  if (path === "runtime/byoc/authorize/complete") {
    return 55_000;
  }
  if (path === "runtime/byoc/hosted/azure/migrate") {
    return 95_000;
  }
  if (/^u\/[^/]+\/turn$/.test(path)) {
    return ONE_TURN_TIMEOUT_MS;
  }
  if (path === "files/analyze") return 130_000;
  if (path === "information-exchange/prepare") return 95_000;
  if (path === "email/draft" || path === "email/draft/save")
    return ONE_EMAIL_DRAFT_TIMEOUT_MS;
  if (path === "email/information-requests/scan")
    return ONE_KYC_SCAN_TIMEOUT_MS;
  // Streaming routes (agent-chat, any `/stream` endpoint, or a caller that
  // asks for text/event-stream) hold open far longer than a JSON call, so the
  // 45s API deadline would sever them mid-body. They get the stream budget.
  const acceptsEventStream =
    acceptHeader?.toLowerCase().includes("text/event-stream") ?? false;
  const isKnownStreamRoute =
    path === "agent-chat" || path === "pod/agent-chat" || path.endsWith("/stream");
  if (acceptsEventStream || isKnownStreamRoute) {
    return ONE_STREAM_TIMEOUT_MS;
  }
  return ONE_API_TIMEOUT_MS;
}

/** The Kai proxy's signal resolution, ported verbatim in behavior: a null
 * timeout yields the bare request signal, so a client disconnect still cancels
 * the upstream fetch and nothing else does. */
function resolveUpstreamSignal(
  requestSignal: AbortSignal,
  timeoutMs: number | null,
): AbortSignal {
  if (!timeoutMs) {
    return requestSignal;
  }
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const anySignal = (
    AbortSignal as typeof AbortSignal & {
      any?: (signals: AbortSignal[]) => AbortSignal;
    }
  ).any;
  if (typeof anySignal === "function") {
    return anySignal([requestSignal, timeoutSignal]);
  }
  const controller = new AbortController();
  const abortFrom = (signal: AbortSignal) => {
    if (controller.signal.aborted) return;
    controller.abort(signal.reason);
  };
  if (requestSignal.aborted) {
    abortFrom(requestSignal);
  } else if (timeoutSignal.aborted) {
    abortFrom(timeoutSignal);
  } else {
    requestSignal.addEventListener("abort", () => abortFrom(requestSignal), {
      once: true,
    });
    timeoutSignal.addEventListener("abort", () => abortFrom(timeoutSignal), {
      once: true,
    });
  }
  return controller.signal;
}

async function proxyRequest(request: NextRequest, params: { path: string[] }) {
  const requestId = resolveRequestId(request);
  const path = params.path.join("/");
  const isPublicBooking = path === "calendar/booking/public";
  const url = `${getPythonApiUrl(request)}/api/one/${path}${request.nextUrl.search}`;
  const authHeader = request.headers.get("authorization");
  const hushhConsentHeader = request.headers.get("x-hushh-consent");
  // The owner's chat key (derived in the browser from the vault key). Chat
  // history is sealed with it; forwarded as-is and never logged or cached.
  const chatKeyHeader = request.headers.get(ONE_CHAT_KEY_HEADER);
  const voiceTurnIdHeader =
    request.headers.get("x-voice-turn-id") ||
    request.headers.get("X-Voice-Turn-Id");
  const acceptHeader = request.headers.get("accept");
  const contentType = request.headers.get("content-type") || "";

  try {
    const headers = createUpstreamHeaders(requestId);
    if (isPublicBooking) {
      // The guest capability is the only authority for this endpoint, even in a signed-in browser.
      if (authHeader?.startsWith("Booking ")) headers.set("Authorization", authHeader);
      const hold = request.headers.get("x-calendar-hold");
      if (request.method === "DELETE" && hold) headers.set("X-Calendar-Hold", hold);
    } else {
      if (authHeader) headers.set("Authorization", authHeader);
      if (hushhConsentHeader) headers.set("X-Hushh-Consent", hushhConsentHeader);
      if (chatKeyHeader) headers.set(ONE_CHAT_KEY_HEADER, chatKeyHeader);
      if (voiceTurnIdHeader) headers.set("X-Voice-Turn-Id", voiceTurnIdHeader);
    }
    if (acceptHeader) headers.set("Accept", acceptHeader);
    const isPendingCard = request.method === "GET" && path === "connections/requests/pending-card";
    if (isPendingCard) {
      for (const name of ["X-Connection-Person-Ref", "X-Agent-Conversation-Id"]) {
        const value = request.headers.get(name);
        if (value) headers.set(name, value);
      }
    }
    if (path.startsWith("files/")) {
      for (const name of ["X-Files-Library-Id", "X-Files-Mutation-Lease"]) {
        const value = request.headers.get(name);
        if (value) headers.set(name, value);
      }
    }
    const isSharedCipherUpload =
      path === "answer-requests/shared-objects" && request.method === "POST";
    if (isSharedCipherUpload) {
      for (const name of [
        "X-Cipher-Sha256",
        "X-Cipher-Plaintext-Bytes",
        "X-Cipher-Mime-Type",
        "X-Cipher-Ttl-Seconds",
      ]) {
        const value = request.headers.get(name);
        if (value) headers.set(name, value);
      }
    }

    let body: BodyInit | undefined;
    if (request.method !== "GET" && request.method !== "HEAD") {
      if (isPublicBooking) {
        headers.set("Content-Type", contentType || "application/json");
        body = (await readCircleChatBody(request, PUBLIC_BOOKING_MAX_REQUEST_BYTES)) || undefined;
      } else if (isSharedCipherUpload) {
        headers.set("Content-Type", "application/octet-stream");
        const bytes = await readBoundedBinaryBody(request, SHARED_CIPHER_MAX_REQUEST_BYTES);
        body = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      } else {
        headers.set("Content-Type", contentType || "application/json");
        body =
          (await (/^circles\/[^/]+\/photo$/.test(path)
            ? readCircleChatBody(request, 430000)
            : /^circles\/[^/]+\/chat(?:\/|$)/.test(path)
              ? readCircleChatBody(request)
              : path === "messages" && request.method === "POST"
                ? readCircleChatBody(request, DIRECT_MESSAGE_MAX_REQUEST_BYTES)
                : path.startsWith("wallet/card-access")
                  ? readCircleChatBody(request, 16384)
                  : path.startsWith("finance/shares")
                    ? readCircleChatBody(request, 4_000_000)
                  : path === "information-exchange/envelopes/allow"
                    ? readCircleChatBody(request, 6_000_000)
                  : /^files\/objects\/[a-f0-9]{64}\/[a-f0-9]{64}$/.test(path)
                    ? readCircleChatBody(request, 5_770_000)
                    : path === "files/analyze"
                      ? readCircleChatBody(request, 393216)
                      : path === "files/storage"
                        ? readCircleChatBody(request, 512)
                        : request.text())) || undefined;
      }
    }

    const send = request.method === "GET" && REPEATABLE_READS.has(path) ? fetchRepeatableRead : fetch;
    const response = await send(url, {
      method: request.method,
      ...(isPublicBooking || isPendingCard || /^people\/[^/]+\/financial-packets$/.test(path) ? { cache: "no-store" as const } : {}),
      headers,
      body,
      signal: resolveUpstreamSignal(
        request.signal,
        resolveOneUpstreamTimeoutMs(path, acceptHeader),
      ),
    });

    // A streamed upstream must be handed through untouched. The JSON path below
    // buffers the whole body and swallows a parse failure into `{}`, which for
    // an event-stream means the caller receives an empty object with status 200
    // -- no frames, no error, and nothing to distinguish "the stream broke"
    // from "there was nothing to send". The Kai proxy passes streams through
    // for the same reason. Gated on the upstream content type, so every JSON
    // route on this proxy keeps the exact behaviour it had.
    const responseContentType = response.headers.get("content-type");
    if (request.method === "GET" && /^wallet\/card-access\/artwork\/assets\/[a-f0-9]{64}$/.test(path) && response.ok) {
      if (!["image/png", "image/jpeg", "image/webp"].includes(responseContentType || "")) return new Response(null, { status: 502, headers: privateResponseHeaders(response) });
      const artworkHeaders = privateResponseHeaders(response);
      artworkHeaders.set("Content-Type", responseContentType!);
      artworkHeaders.set("X-Content-Type-Options", "nosniff");
      artworkHeaders.set("x-request-id", requestId);
      return new Response(response.body, { status: response.status, headers: artworkHeaders });
    }
    if (
      request.method === "GET" &&
      /^messages\/conversations\/[^/]+\/messages\/[^/]+\/attachment$/.test(
        path,
      ) &&
      response.ok
    ) {
      const headers = privateResponseHeaders(response);
      headers.set(
        "Content-Type",
        responseContentType || "application/octet-stream",
      );
      headers.set("Content-Disposition", "attachment");
      headers.set("X-Content-Type-Options", "nosniff");
      headers.set("x-request-id", requestId);
      return new Response(response.body, { status: response.status, headers });
    }
    if (
      request.method === "GET" &&
      /^answer-requests\/[^/]+\/shared-object$/.test(path) &&
      response.ok
    ) {
      const cipherHeaders = privateResponseHeaders(response);
      cipherHeaders.set("Content-Type", "application/octet-stream");
      cipherHeaders.set("Content-Disposition", "attachment");
      cipherHeaders.set("X-Content-Type-Options", "nosniff");
      cipherHeaders.set("x-request-id", requestId);
      for (const name of ["x-cipher-object-id", "x-cipher-sha256", "x-cipher-plaintext-bytes"]) {
        const value = response.headers.get(name);
        if (value) cipherHeaders.set(name, value);
      }
      return new Response(response.body, { status: response.status, headers: cipherHeaders });
    }
    if (responseContentType?.includes("text/event-stream")) {
      return new Response(response.body, {
        status: response.status,
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "private, no-store, no-cache, no-transform",
          Pragma: "no-cache",
          Connection: "keep-alive",
          // Stops a compressing hop buffering the body in order to encode it.
          "Content-Encoding": "none",
          "X-Accel-Buffering": "no",
          "x-request-id": requestId,
        },
      });
    }

    // The active-workflow read uses 204 to mean no unfinished run. Adding a
    // JSON body to that status throws and turns a valid empty state into 502.
    if (response.status === 204) {
      const headers = privateResponseHeaders(response);
      headers.set("x-request-id", requestId);
      return new Response(null, { status: 204, headers });
    }

    const data = await response.json().catch(() => ({}));
    return withRequestIdJson(requestId, data, {
      status: response.status,
      headers: privateResponseHeaders(response),
    });
  } catch (error) {
    if (error instanceof RangeError) {
      return withRequestIdJson(
        requestId,
        isPublicBooking ? { detail: "Booking request is too large." } : { error: "Chat request is too large" },
        { status: 413, headers: privateResponseHeaders() },
      );
    }
    if (path === "calendar/schedule/availability") {
      const timedOut = isUpstreamTimeoutError(error) || (error instanceof DOMException && error.name === "TimeoutError");
      return withRequestIdJson(requestId, { detail: {
        reason_code: timedOut ? "calendar_backend_timeout" : "calendar_backend_unavailable",
        message: timedOut ? "The Calendar service took too long to respond. Try again." : "The Calendar service could not be reached. Try again shortly.",
      } }, { status: timedOut ? 504 : 503, headers: privateResponseHeaders() });
    }
    const statusCode = isUpstreamTimeoutError(error) ? 504 : 502;
    return withRequestIdJson(
      requestId,
      {
        error: "One API unavailable",
        message:
          "The request could not be completed right now. Please try again.",
      },
      { status: statusCode, headers: privateResponseHeaders() },
    );
  }
}

export async function GET(
  request: NextRequest,
  props: { params: Promise<{ path: string[] }> },
) {
  return proxyRequest(request, await props.params);
}

export async function POST(
  request: NextRequest,
  props: { params: Promise<{ path: string[] }> },
) {
  return proxyRequest(request, await props.params);
}

export async function PUT(
  request: NextRequest,
  props: { params: Promise<{ path: string[] }> },
) {
  return proxyRequest(request, await props.params);
}

export async function PATCH(
  request: NextRequest,
  props: { params: Promise<{ path: string[] }> },
) {
  return proxyRequest(request, await props.params);
}

export async function DELETE(
  request: NextRequest,
  props: { params: Promise<{ path: string[] }> },
) {
  return proxyRequest(request, await props.params);
}
