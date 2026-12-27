import { NextRequest, NextResponse } from "next/server";
import { fetchPythonApi } from "@/app/api/_utils/backend";

export const dynamic = "force-dynamic";

const VALID_LOGO_SYMBOL_RE = /^[A-Z0-9][A-Z0-9.-]{0,15}$/;

/** First-party Hub-cached stock logo proxy; prevents leaking user IP or portfolio tickers to 3P CDNs. */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ symbol: string }> },
) {
  const { symbol: rawSymbol } = await context.params;
  const normalized = String(rawSymbol || "")
    .trim()
    .toUpperCase()
    .replace(/\.PNG$/i, "");
  if (!VALID_LOGO_SYMBOL_RE.test(normalized)) {
    return new NextResponse(null, { status: 400 });
  }
  try {
    const response = await fetchPythonApi(
      `/api/market/logo/${encodeURIComponent(normalized)}`,
      {
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(8_000)]),
      },
      request,
    );
    if (!response.ok) {
      if (response.status === 400) {
        return new NextResponse(null, { status: 400 });
      }
      // Return 404 on upstream logo miss so SymbolAvatar falls back cleanly to its
      // circular brand monogram / Cash icon instead of rendering a square SVG inside a circle.
      return new NextResponse(null, {
        status: 404,
        headers: {
          "Cache-Control": "public, max-age=3600",
          "X-Logo-Fallback": "monogram",
        },
      });
    }
    const bytes = await response.arrayBuffer();
    const contentType = response.headers.get("content-type") || "image/png";
    return new NextResponse(bytes, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Cache-Control":
          response.headers.get("cache-control") ||
          "public, max-age=86400, stale-while-revalidate=604800",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    return new NextResponse(null, {
      status: 404,
      headers: {
        "Cache-Control": "public, max-age=300",
        "X-Logo-Fallback": "monogram",
      },
    });
  }
}
