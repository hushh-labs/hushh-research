// Thin pass-through for desktop sign-in. The backend owns every decision; this
// forwards the body, the visitor's address for rate limits and, for approval,
// their Firebase identity. The app's own process calls exchange without one.

import { NextResponse, type NextRequest } from "next/server";
import { getPythonApiUrl } from "@/app/api/_utils/backend";

const REQUEST_TIMEOUT_MS = 30000;

export async function proxyDesktopSignIn(request: NextRequest, action: "approve" | "exchange") {
  const headers = new Headers({ "Content-Type": "application/json" });
  for (const name of ["authorization", "x-forwarded-for"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  let status = 503;
  let body: unknown = {
    detail: {
      code: "DESKTOP_SIGN_IN_UNAVAILABLE",
      message: "Desktop sign-in is temporarily unavailable. Try again shortly.",
    },
  };
  try {
    const response = await fetch(`${getPythonApiUrl(request)}/api/auth/desktop/${action}`, {
      method: "POST",
      headers,
      body: await request.text(),
      cache: "no-store",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    body = await response.json();
    status = response.status;
  } catch {
    // Keep the fixed message: nothing about the upstream failure reaches the page.
  }
  return NextResponse.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
}
