import { NextResponse, type NextRequest } from "next/server";

import { fetchPythonApi } from "@/app/api/_utils/backend";
import {
  classifyEmailUnsubscribeToken,
  isProductionEmailUnsubscribeEnv,
  manageHrefForCategory,
} from "@/lib/services/email-unsubscribe-service";

const NO_STORE_HEADERS = {
  "Cache-Control": "private, no-store, max-age=0",
  Pragma: "no-cache",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
};

const PROD_DEFAULT_PLG_UPSTREAM_ORIGIN = "https://metrics.hussh.si";
const PROD_ALLOWED_PLG_UPSTREAM_ORIGINS = new Set([
  "https://metrics.hussh.si",
  "https://metrics.hussh.ai",
]);
const NON_PROD_ALLOWED_PLG_UPSTREAM_ORIGINS = new Set([
  "https://metrics.hussh.si",
  "https://metrics.hussh.ai",
  "http://127.0.0.1:8080",
]);

const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 30;
const RATE_LIMIT_MAX_BUCKETS = 2048;
const rateLimitBuckets = new Map<string, { count: number; resetAt: number }>();

export function resetEmailUnsubscribeRateLimitForTests(): void {
  rateLimitBuckets.clear();
}

function clientIpKey(request: NextRequest): string {
  const forwarded = request.headers.get("x-forwarded-for") || "";
  const parts = forwarded
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length > 0) {
    return parts[parts.length - 1]!.slice(0, 64);
  }
  return (request.headers.get("x-real-ip") || "anonymous").trim().slice(0, 64);
}

function checkRateLimit(request: NextRequest, method: "GET" | "POST"): boolean {
  const now = Date.now();
  const key = `${method}:${clientIpKey(request)}`;
  const existing = rateLimitBuckets.get(key);
  if (existing && existing.resetAt > now) {
    if (existing.count >= RATE_LIMIT_MAX_REQUESTS) {
      return false;
    }
    existing.count += 1;
    return true;
  }
  if (rateLimitBuckets.size >= RATE_LIMIT_MAX_BUCKETS) {
    for (const [k, entry] of rateLimitBuckets.entries()) {
      if (entry.resetAt <= now) {
        rateLimitBuckets.delete(k);
      }
      if (rateLimitBuckets.size < RATE_LIMIT_MAX_BUCKETS) break;
    }
    if (rateLimitBuckets.size >= RATE_LIMIT_MAX_BUCKETS) {
      const oldestKey = rateLimitBuckets.keys().next().value;
      if (oldestKey) rateLimitBuckets.delete(oldestKey);
    }
  }
  rateLimitBuckets.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
  return true;
}

function resolveCanonicalOneOrigin(): string {
  const appEnv = String(process.env.NEXT_PUBLIC_APP_ENV || "")
    .trim()
    .toLowerCase();
  if (appEnv === "production") return "https://one.hussh.ai";
  if (appEnv === "uat") return "https://uat.one.hussh.ai";
  return "https://dev.one.hussh.ai";
}

/**
 * Resolve upstream Matrix PLG origin strictly:
 * - Production defaults to `https://metrics.hussh.si`, allows only production
 *   Matrix HTTPS origins (never `127.0.0.1`), and fails closed (`null`) if
 *   `PLG_UNSUBSCRIBE_UPSTREAM_ORIGIN` is set to an unrecognized origin.
 * - Non-production fails closed (`null`) unless `PLG_UNSUBSCRIBE_UPSTREAM_ORIGIN`
 *   is explicitly configured to an allowed origin (never silently falling back
 *   to production `metrics.hussh.si`).
 */
function resolvePlgUpstreamOrigin(): string | null {
  const isProd = isProductionEmailUnsubscribeEnv();
  const configured = String(
    process.env.PLG_UNSUBSCRIBE_UPSTREAM_ORIGIN || "",
  ).trim();
  if (!configured) {
    return isProd ? PROD_DEFAULT_PLG_UPSTREAM_ORIGIN : null;
  }
  try {
    const parsed = new URL(configured);
    if (
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      (parsed.pathname !== "" && parsed.pathname !== "/")
    ) {
      return null;
    }
    const allowed = isProd
      ? PROD_ALLOWED_PLG_UPSTREAM_ORIGINS
      : NON_PROD_ALLOWED_PLG_UPSTREAM_ORIGINS;
    return allowed.has(parsed.origin) ? parsed.origin : null;
  } catch {
    return null;
  }
}

class BodyLimitError extends Error {}
class BodyMalformedError extends Error {}

async function boundedBytes(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<Uint8Array> {
  if (!body) throw new BodyMalformedError("empty_body");
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  const deadline = Date.now() + 5_000;
  let total = 0;
  let complete = false;
  try {
    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new BodyMalformedError("body_timeout");
      let timer: ReturnType<typeof setTimeout> | undefined;
      let result: ReadableStreamReadResult<Uint8Array>;
      try {
        result = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new BodyMalformedError("body_timeout")),
              remaining,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      if (result.done) {
        complete = true;
        break;
      }
      total += result.value.byteLength;
      if (total > limit) throw new BodyLimitError("body_limit");
      chunks.push(result.value);
    }
    if (total === 0) throw new BodyMalformedError("empty_body");
    const joined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      joined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return joined;
  } finally {
    if (!complete) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function boundedUtf8Text(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<string> {
  const bytes = await boundedBytes(body, limit);
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

type PostBodyValidation =
  | { ok: true }
  | { ok: false; status: 400 | 413 | 415; message: string };

async function validatePostBody(
  request: NextRequest,
): Promise<PostBodyValidation> {
  const rawContentType = String(request.headers.get("content-type") || "").trim();
  const mediaType = rawContentType.split(";")[0]?.trim().toLowerCase() || "";
  const byteLimit = mediaType === "multipart/form-data" ? 1024 : 256;

  const declared = request.headers.get("content-length");
  if (declared !== null) {
    if (!/^\d+$/.test(declared) || Number(declared) > byteLimit) {
      return { ok: false, status: 413, message: "Request body too large" };
    }
    if (Number(declared) === 0) {
      return { ok: false, status: 400, message: "Invalid unsubscribe request" };
    }
  }

  try {
    if (mediaType === "application/json") {
      const text = await boundedUtf8Text(request.body, byteLimit);
      const parsed: unknown = JSON.parse(text);
      if (
        !parsed ||
        typeof parsed !== "object" ||
        Array.isArray(parsed) ||
        Object.keys(parsed).length !== 1 ||
        (parsed as Record<string, unknown>).action !== "unsubscribe"
      ) {
        return { ok: false, status: 400, message: "Invalid unsubscribe request" };
      }
      return { ok: true };
    }

    if (mediaType === "application/x-www-form-urlencoded") {
      const text = await boundedUtf8Text(request.body, byteLimit);
      const entries = [...new URLSearchParams(text).entries()];
      const entry = entries[0];
      if (entries.length !== 1 || !entry) {
        return { ok: false, status: 400, message: "Invalid unsubscribe request" };
      }
      const valid =
        (entry[0] === "List-Unsubscribe" && entry[1] === "One-Click") ||
        (entry[0] === "action" && entry[1] === "unsubscribe");
      return valid
        ? { ok: true }
        : { ok: false, status: 400, message: "Invalid unsubscribe request" };
    }

    if (mediaType === "multipart/form-data") {
      const bytes = await boundedBytes(request.body, byteLimit);
      const synthetic = new Request("https://one.local/unsubscribe", {
        method: "POST",
        headers: { "Content-Type": rawContentType },
        body: Buffer.from(bytes),
      });
      const form = await synthetic.formData();
      const entries = [...form.entries()];
      const entry = entries[0];
      if (
        entries.length !== 1 ||
        !entry ||
        entry[0] !== "List-Unsubscribe" ||
        typeof entry[1] !== "string" ||
        entry[1].trim() !== "One-Click"
      ) {
        return { ok: false, status: 400, message: "Invalid unsubscribe request" };
      }
      return { ok: true };
    }

    return { ok: false, status: 415, message: "Unsupported media type" };
  } catch (error) {
    if (error instanceof BodyLimitError) {
      return { ok: false, status: 413, message: "Request body too large" };
    }
    return { ok: false, status: 400, message: "Invalid unsubscribe request" };
  }
}

async function parseVerifiedUpstreamJson(
  response: Response,
  requiredFlag: "canUnsubscribe" | "unsubscribed",
): Promise<boolean> {
  const contentType =
    response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ||
    "";
  if (contentType !== "application/json") {
    return false;
  }
  try {
    const text = await boundedUtf8Text(response.body, 1024);
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }
    const record = parsed as Record<string, unknown>;
    return record.version === 1 && record[requiredFlag] === true;
  } catch {
    return false;
  }
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ token: string }> },
) {
  if (!checkRateLimit(request, "GET")) {
    return NextResponse.json(
      { error: "Too many requests. Please try again shortly." },
      { status: 429, headers: { ...NO_STORE_HEADERS, "Retry-After": "60" } },
    );
  }
  if (request.nextUrl.search) {
    return NextResponse.json(
      { error: "Invalid unsubscribe link" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const { token: rawToken } = await context.params;
  const token = String(rawToken || "").trim();
  const category = classifyEmailUnsubscribeToken(token);
  if (!category) {
    return NextResponse.json(
      { error: "Invalid unsubscribe link" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const manageHref = manageHrefForCategory(category);
  if (category === "preview") {
    return NextResponse.json(
      {
        version: 1,
        canUnsubscribe: true,
        category: "preview",
        manageHref,
        preview: true,
      },
      { status: 200, headers: NO_STORE_HEADERS },
    );
  }

  if (category === "activity" || category === "welcome") {
    return NextResponse.json(
      {
        version: 1,
        canUnsubscribe: true,
        category,
        manageHref,
        preview: false,
      },
      { status: 200, headers: NO_STORE_HEADERS },
    );
  }

  const upstreamOrigin = resolvePlgUpstreamOrigin();
  if (!upstreamOrigin) {
    return NextResponse.json(
      { error: "Unsubscribe service temporarily unavailable" },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }

  try {
    const upstream = await fetch(
      `${upstreamOrigin}/integrations/plg/email-unsubscribe/${encodeURIComponent(token)}`,
      {
        method: "GET",
        redirect: "error",
        cache: "no-store",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        headers: {
          Accept: "application/json",
          Origin: resolveCanonicalOneOrigin(),
        },
        signal: AbortSignal.timeout(8_000),
      },
    );
    if (upstream.status === 409) {
      return NextResponse.json(
        {
          error: "Legacy email link requires account check",
          code: "LEGACY_LINK",
          manageHref,
        },
        { status: 409, headers: NO_STORE_HEADERS },
      );
    }
    if ([400, 404, 410].includes(upstream.status)) {
      return NextResponse.json(
        { error: "Invalid unsubscribe link" },
        { status: 404, headers: NO_STORE_HEADERS },
      );
    }
    if (
      !upstream.ok ||
      !(await parseVerifiedUpstreamJson(upstream, "canUnsubscribe"))
    ) {
      return NextResponse.json(
        { error: "Unsubscribe service temporarily unavailable" },
        { status: 503, headers: NO_STORE_HEADERS },
      );
    }
    return NextResponse.json(
      {
        version: 1,
        canUnsubscribe: true,
        category: "updates",
        manageHref,
        preview: false,
      },
      { status: 200, headers: NO_STORE_HEADERS },
    );
  } catch {
    return NextResponse.json(
      { error: "Unsubscribe service temporarily unavailable" },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ token: string }> },
) {
  if (!checkRateLimit(request, "POST")) {
    return NextResponse.json(
      { error: "Too many requests. Please try again shortly." },
      { status: 429, headers: { ...NO_STORE_HEADERS, "Retry-After": "60" } },
    );
  }
  if (request.nextUrl.search) {
    return NextResponse.json(
      { error: "Invalid unsubscribe link" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const { token: rawToken } = await context.params;
  const token = String(rawToken || "").trim();
  const category = classifyEmailUnsubscribeToken(token);
  if (!category) {
    return NextResponse.json(
      { error: "Invalid unsubscribe link" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const bodyCheck = await validatePostBody(request);
  if (!bodyCheck.ok) {
    return NextResponse.json(
      { error: bodyCheck.message },
      { status: bodyCheck.status, headers: NO_STORE_HEADERS },
    );
  }

  const manageHref = manageHrefForCategory(category);
  if (category === "preview") {
    return NextResponse.json(
      {
        version: 1,
        unsubscribed: true,
        category: "preview",
        manageHref,
        preview: true,
      },
      { status: 200, headers: NO_STORE_HEADERS },
    );
  }

  if (category === "activity") {
    try {
      const upstream = await fetchPythonApi(
        `/api/one/plg/attempt-email/unsubscribe?token=${encodeURIComponent(token)}`,
        {
          method: "POST",
          redirect: "error",
          cache: "no-store",
          referrerPolicy: "no-referrer",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: "List-Unsubscribe=One-Click",
          signal: AbortSignal.timeout(10_000),
        },
      );
      if ([400, 404, 410].includes(upstream.status)) {
        return NextResponse.json(
          { error: "Invalid unsubscribe link" },
          { status: 404, headers: NO_STORE_HEADERS },
        );
      }
      const contentType =
        upstream.headers
          .get("content-type")
          ?.split(";")[0]
          ?.trim()
          .toLowerCase() || "";
      if (!upstream.ok || !contentType.startsWith("text/html")) {
        return NextResponse.json(
          { error: "Unsubscribe could not be confirmed" },
          { status: 503, headers: NO_STORE_HEADERS },
        );
      }
      return NextResponse.json(
        {
          version: 1,
          unsubscribed: true,
          category: "activity",
          manageHref,
          preview: false,
        },
        { status: 200, headers: NO_STORE_HEADERS },
      );
    } catch {
      return NextResponse.json(
        { error: "Unsubscribe could not be confirmed" },
        { status: 503, headers: NO_STORE_HEADERS },
      );
    }
  }

  if (category === "welcome") {
    try {
      const upstream = await fetchPythonApi(
        `/api/account/welcome/unsubscribe?token=${encodeURIComponent(token)}`,
        {
          method: "POST",
          redirect: "error",
          cache: "no-store",
          referrerPolicy: "no-referrer",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: "List-Unsubscribe=One-Click",
          signal: AbortSignal.timeout(10_000),
        },
      );
      if ([400, 404, 410].includes(upstream.status)) {
        return NextResponse.json(
          { error: "Invalid unsubscribe link" },
          { status: 404, headers: NO_STORE_HEADERS },
        );
      }
      if (
        !upstream.ok ||
        !(await parseVerifiedUpstreamJson(upstream, "unsubscribed"))
      ) {
        return NextResponse.json(
          { error: "Unsubscribe could not be confirmed" },
          { status: 503, headers: NO_STORE_HEADERS },
        );
      }
      return NextResponse.json(
        {
          version: 1,
          unsubscribed: true,
          category: "welcome",
          manageHref,
          preview: false,
        },
        { status: 200, headers: NO_STORE_HEADERS },
      );
    } catch {
      return NextResponse.json(
        { error: "Unsubscribe could not be confirmed" },
        { status: 503, headers: NO_STORE_HEADERS },
      );
    }
  }

  const upstreamOrigin = resolvePlgUpstreamOrigin();
  if (!upstreamOrigin) {
    return NextResponse.json(
      { error: "Unsubscribe could not be confirmed" },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }

  try {
    const upstream = await fetch(
      `${upstreamOrigin}/integrations/plg/email-unsubscribe/${encodeURIComponent(token)}`,
      {
        method: "POST",
        redirect: "error",
        cache: "no-store",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Origin: resolveCanonicalOneOrigin(),
        },
        body: JSON.stringify({ action: "unsubscribe" }),
        signal: AbortSignal.timeout(8_000),
      },
    );
    if (upstream.status === 409) {
      return NextResponse.json(
        {
          error: "Legacy email link requires account check",
          code: "LEGACY_LINK",
          manageHref,
        },
        { status: 409, headers: NO_STORE_HEADERS },
      );
    }
    if ([400, 404, 410].includes(upstream.status)) {
      return NextResponse.json(
        { error: "Invalid unsubscribe link" },
        { status: 404, headers: NO_STORE_HEADERS },
      );
    }
    if (
      !upstream.ok ||
      !(await parseVerifiedUpstreamJson(upstream, "unsubscribed"))
    ) {
      return NextResponse.json(
        { error: "Unsubscribe could not be confirmed" },
        { status: 503, headers: NO_STORE_HEADERS },
      );
    }
    return NextResponse.json(
      {
        version: 1,
        unsubscribed: true,
        category: "updates",
        manageHref,
        preview: false,
      },
      { status: 200, headers: NO_STORE_HEADERS },
    );
  } catch {
    return NextResponse.json(
      { error: "Unsubscribe could not be confirmed" },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }
}
