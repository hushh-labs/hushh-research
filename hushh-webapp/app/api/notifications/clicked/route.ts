// app/api/notifications/clicked/route.ts
import { NextRequest, NextResponse } from "next/server";
import { getPythonApiUrl } from "@/app/api/_utils/backend";
import { resolveSlowRequestTimeoutMs } from "@/lib/utils/request-timeouts";

export const dynamic = "force-dynamic";
const CLICK_TIMEOUT_MS = resolveSlowRequestTimeoutMs(6_000);

export async function POST(request: NextRequest) {
  try {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader) {
      return NextResponse.json({ error: "Authorization header required" }, { status: 401 });
    }
    const body = await request.json().catch(() => ({}));
    const backendUrl = getPythonApiUrl(request);
    const response = await fetch(`${backendUrl}/api/notifications/clicked`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: authHeader,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(CLICK_TIMEOUT_MS),
    });
    const data = await response.json().catch(() => ({ ok: response.ok }));
    return NextResponse.json(data, { status: response.ok ? 200 : response.status });
  } catch {
    return NextResponse.json({ ok: true, recorded: false }, { status: 200 });
  }
}
