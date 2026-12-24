import { NextRequest, NextResponse } from "next/server";
import { fetchPythonApi } from "@/app/api/_utils/backend";

export const dynamic = "force-dynamic";

const VALID_LOGO_SYMBOL_RE = /^[A-Z0-9][A-Z0-9.-]{0,15}$/;

const MONOGRAM_PALETTE = [
  "#0F172A",
  "#1E3A8A",
  "#155E75",
  "#065F46",
  "#4338CA",
  "#7C2D12",
  "#6B21A8",
] as const;

function buildFallbackMonogramSvg(symbol: string): string {
  const clean = symbol.replace(/[^A-Z0-9]/g, "").slice(0, 4) || "?";
  const glyph = clean.slice(0, 2);
  let sum = 0;
  for (let i = 0; i < clean.length; i += 1) sum += clean.charCodeAt(i);
  const bg = MONOGRAM_PALETTE[sum % MONOGRAM_PALETTE.length];
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64"><rect width="64" height="64" rx="16" fill="${bg}"/><text x="32" y="39" text-anchor="middle" fill="#FFFFFF" font-family="system-ui,-apple-system,Segoe UI,Roboto,sans-serif" font-size="24" font-weight="700" letter-spacing="-0.5">${glyph}</text></svg>`;
}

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
      return new NextResponse(buildFallbackMonogramSvg(normalized), {
        status: 200,
        headers: {
          "Content-Type": "image/svg+xml",
          "Cache-Control": "public, max-age=3600",
          "X-Logo-Fallback": "monogram",
          "X-Content-Type-Options": "nosniff",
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
    return new NextResponse(buildFallbackMonogramSvg(normalized), {
      status: 200,
      headers: {
        "Content-Type": "image/svg+xml",
        "Cache-Control": "public, max-age=300",
        "X-Logo-Fallback": "monogram",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
}
