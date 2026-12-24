import { NextRequest, NextResponse } from "next/server";
import { getPythonApiUrl } from "@/app/api/_utils/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const authorization = request.headers.get("authorization");
  if (!authorization) {
    return NextResponse.json({ detail: "Authorization required" }, { status: 401 });
  }
  try {
    const upstream = await fetch(`${getPythonApiUrl(request)}/api/consent/history/clear`, {
      method: "POST",
      headers: { Authorization: authorization },
      cache: "no-store",
    });
    return new NextResponse(upstream.body, {
      status: upstream.status,
      headers: { "Content-Type": upstream.headers.get("content-type") ?? "application/json" },
    });
  } catch (error) {
    console.error("[api/consent/history/clear] Proxy error:", error);
    return NextResponse.json({ detail: "History could not be cleared" }, { status: 502 });
  }
}
