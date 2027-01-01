// app/api/notifications/desktop/inbox/route.ts
import { NextRequest, NextResponse } from "next/server";
import { getPythonApiUrl } from "@/app/api/_utils/backend";
import { resolveSlowRequestTimeoutMs } from "@/lib/utils/request-timeouts";

export const dynamic = "force-dynamic";
const INBOX_TIMEOUT_MS = resolveSlowRequestTimeoutMs(10_000);

/** The desktop app reads its waiting notifications here with its own credential. */
export async function POST(request: NextRequest) {
  const authHeader = request.headers.get("Authorization");
  if (!authHeader?.startsWith("Desktop ")) {
    return NextResponse.json({ error: "Desktop credential required" }, { status: 401 });
  }
  try {
    const response = await fetch(`${getPythonApiUrl(request)}/api/notifications/desktop/inbox`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: authHeader },
      body: await request.text(),
      cache: "no-store",
      signal: AbortSignal.timeout(INBOX_TIMEOUT_MS),
    });
    return NextResponse.json(await response.json(), {
      status: response.status,
      headers: { "Cache-Control": "no-store" },
    });
  } catch {
    return NextResponse.json({ error: "Notifications unavailable" }, { status: 503 });
  }
}
