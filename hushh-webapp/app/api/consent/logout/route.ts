// app/api/consent/logout/route.ts

/**
 * Logout API - Destroy Session Tokens
 *
 * Proxies to Python backend to destroy all session tokens.
 * Called when user logs out.
 */

import { NextRequest, NextResponse } from "next/server";
import { getPythonApiUrl } from "@/app/api/_utils/backend";
import {
  invalidJsonPayloadResponse,
  readJsonObject,
} from "@/app/api/_utils/json-body";


const NO_STORE_HEADERS = {
  "Cache-Control": "private, no-store",
  Pragma: "no-cache",
} as const;

export async function POST(request: NextRequest) {
  try {
    const body = (await readJsonObject(request)) as { userId?: string } | null;
    if (!body) {
      return invalidJsonPayloadResponse();
    }
    const { userId } = body;

    if (!userId) {
      return NextResponse.json(
        { error: "userId is required" },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }

    const forwardHeaders: Record<string, string> = {
      "Content-Type": "application/json",
    };
    const authorization = request.headers.get("authorization");
    if (authorization) {
      forwardHeaders.Authorization = authorization;
    }
    const consentHeader = request.headers.get("x-hushh-consent");
    if (consentHeader) {
      forwardHeaders["X-Hushh-Consent"] = consentHeader;
    }

    const response = await fetch(`${getPythonApiUrl(request)}/api/consent/logout`, {
      method: "POST",
      headers: forwardHeaders,
      body: JSON.stringify({ userId }),
    });

    if (!response.ok) {
      return NextResponse.json(
        { error: "Failed to destroy session tokens" },
        { status: response.status, headers: NO_STORE_HEADERS },
      );
    }

    const data = await response.json();
    return NextResponse.json(data, { headers: NO_STORE_HEADERS });
  } catch (error) {
    if (process.env.NODE_ENV !== "production") {
      console.error("[API] Logout error:", error);
    }
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500, headers: NO_STORE_HEADERS },
    );
  }
}
