import { NextResponse, type NextRequest } from "next/server";

import { fetchPythonApi } from "@/app/api/_utils/backend";
import {
  classifyEmailUnsubscribeToken,
  manageHrefForCategory,
} from "@/lib/services/email-unsubscribe-service";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
  Pragma: "no-cache",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
};

const DEFAULT_PLG_UPSTREAM_ORIGIN = "https://metrics.hussh.si";
const ALLOWED_PLG_UPSTREAM_ORIGINS = new Set([
  "https://metrics.hussh.si",
  "https://metrics.hussh.ai",
  "http://127.0.0.1:8080",
]);

function resolvePlgUpstreamOrigin(): string {
  const configured = String(
    process.env.PLG_UNSUBSCRIBE_UPSTREAM_ORIGIN || "",
  ).trim();
  if (!configured) {
    return DEFAULT_PLG_UPSTREAM_ORIGIN;
  }
  try {
    const origin = new URL(configured).origin;
    return ALLOWED_PLG_UPSTREAM_ORIGINS.has(origin)
      ? origin
      : DEFAULT_PLG_UPSTREAM_ORIGIN;
  } catch {
    return DEFAULT_PLG_UPSTREAM_ORIGIN;
  }
}

async function readPostAction(request: NextRequest): Promise<boolean> {
  const contentType = String(request.headers.get("content-type") || "")
    .toLowerCase()
    .split(";")[0]
    ?.trim();
  const rawBody = await request.text().catch(() => "");
  if (rawBody.length > 512) {
    return false;
  }
  if (!rawBody.trim()) {
    return true;
  }
  if (contentType === "application/x-www-form-urlencoded") {
    const params = new URLSearchParams(rawBody);
    const rfcValue = params.get("List-Unsubscribe");
    return !rfcValue || rfcValue === "One-Click";
  }
  if (contentType === "application/json") {
    try {
      const parsed = JSON.parse(rawBody) as { action?: unknown };
      return !parsed.action || parsed.action === "unsubscribe";
    } catch {
      return false;
    }
  }
  return rawBody.includes("List-Unsubscribe=One-Click");
}

export async function GET(
  _request: NextRequest,
  context: { params: Promise<{ token: string }> },
) {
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

  try {
    const upstream = await fetch(
      `${resolvePlgUpstreamOrigin()}/integrations/plg/email-unsubscribe/${encodeURIComponent(token)}`,
      {
        method: "GET",
        cache: "no-store",
        headers: {
          Accept: "application/json",
          Origin: "https://one.hussh.ai",
        },
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (upstream.status === 400 || upstream.status === 404) {
      return NextResponse.json(
        { error: "Invalid unsubscribe link" },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }
    if (!upstream.ok) {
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
  const { token: rawToken } = await context.params;
  const token = String(rawToken || "").trim();
  const category = classifyEmailUnsubscribeToken(token);
  if (!category) {
    return NextResponse.json(
      { error: "Invalid unsubscribe link" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const validAction = await readPostAction(request);
  if (!validAction) {
    return NextResponse.json(
      { error: "Invalid unsubscribe request" },
      { status: 400, headers: NO_STORE_HEADERS },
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
          cache: "no-store",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: "List-Unsubscribe=One-Click",
          signal: AbortSignal.timeout(12_000),
        },
      );
      if (upstream.status === 400 || upstream.status === 404) {
        return NextResponse.json(
          { error: "Invalid unsubscribe link" },
          { status: 400, headers: NO_STORE_HEADERS },
        );
      }
      if (!upstream.ok) {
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
          cache: "no-store",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: "List-Unsubscribe=One-Click",
          signal: AbortSignal.timeout(12_000),
        },
      );
      if (upstream.status === 400 || upstream.status === 404) {
        return NextResponse.json(
          { error: "Invalid unsubscribe link" },
          { status: 400, headers: NO_STORE_HEADERS },
        );
      }
      if (!upstream.ok) {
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

  try {
    const upstream = await fetch(
      `${resolvePlgUpstreamOrigin()}/integrations/plg/email-unsubscribe/${encodeURIComponent(token)}`,
      {
        method: "POST",
        cache: "no-store",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Origin: "https://one.hussh.ai",
        },
        body: JSON.stringify({ action: "unsubscribe" }),
        signal: AbortSignal.timeout(12_000),
      },
    );
    if (upstream.status === 400 || upstream.status === 404) {
      return NextResponse.json(
        { error: "Invalid unsubscribe link" },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }
    if (!upstream.ok) {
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
