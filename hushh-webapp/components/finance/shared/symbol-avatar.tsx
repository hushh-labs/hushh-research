"use client";

import { useCallback, useEffect, useSyncExternalStore, type CSSProperties } from "react";

import { isNative } from "@/lib/capacitor/platform";
import { localCompanyMark } from "@/lib/finance/company-mark";
import { resolveRuntimeBackendUrl } from "@/lib/runtime/settings";
import { cn } from "@/lib/utils";

const DARK_BACKING_LOGO_SYMBOLS = new Set([
  "DIS",
  "HSY",
  "SONY",
  "UBER",
  "NKE",
  "UA",
  "UAA",
  "PYPL",
  "SBUX",
  "ADBE",
  "NFLX",
  "MCD",
  "BA",
  "IBM",
  "QQQ",
  "QQQM",
  "VOO",
  "VTI",
  "IVV",
  "DIA",
  "IWM",
  "SCHD",
  "BND",
  "VNQ",
  "GLD",
]);


type ArtworkState = "pending" | "loaded" | "fallback";
type SettledArtwork = { state: "loaded" | "fallback"; expires: number };
type ActiveArtwork = { result?: SettledArtwork; listeners: Set<() => void> };
const recentArtwork = new Map<string, SettledArtwork>();
const activeArtwork = new Map<string, ActiveArtwork>();
const MAX_RECENT_MARKS = 256;

function rememberArtwork(url: string, result: SettledArtwork) {
  recentArtwork.delete(url);
  recentArtwork.set(url, result);
  const oldest = recentArtwork.keys().next().value;
  if (recentArtwork.size > MAX_RECENT_MARKS && oldest) recentArtwork.delete(oldest);
}

function settleArtwork(url: string, loaded: boolean) {
  const result: SettledArtwork = {
    state: loaded ? "loaded" : "fallback",
    expires: loaded ? Infinity : Date.now() + 5 * 60_000,
  };
  const active = activeArtwork.get(url);
  if (!active) return rememberArtwork(url, result);
  if (active.result?.state === result.state) return;
  active.result = result;
  active.listeners.forEach(notify => notify());
}

// Native lazy images share the browser's in-flight request and decoded bitmap.
// Keep only their outcome while mounted, plus a bounded history for reopened sheets.
function useArtworkState(url: string | null): ArtworkState {
  const subscribe = useCallback((notify: () => void) => {
    if (!url) return () => {};
    const active = activeArtwork.get(url) ?? { result: recentArtwork.get(url), listeners: new Set<() => void>() };
    recentArtwork.delete(url);
    activeArtwork.set(url, active);
    active.listeners.add(notify);
    if (active.result && active.result.expires <= Date.now()) {
      active.result = undefined;
      active.listeners.forEach(update => update());
    }
    return () => {
      active.listeners.delete(notify);
      if (active.listeners.size) return;
      activeArtwork.delete(url);
      if (active.result) rememberArtwork(url, active.result);
    };
  }, [url]);
  const initial = (): ArtworkState => url ? "pending" : "fallback";
  const snapshot = (): ArtworkState => url ? (activeArtwork.get(url)?.result ?? recentArtwork.get(url))?.state ?? "pending" : "fallback";
  return useSyncExternalStore(subscribe, snapshot, initial);
}

function hashText(value: string): number {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) >>> 0;
  }
  return hash;
}

function buildFirstPartyLogoUrl(symbol: string): string {
  const encoded = `${encodeURIComponent(symbol)}.png`;
  if (isNative()) {
    const backendOrigin = resolveRuntimeBackendUrl();
    if (backendOrigin) {
      return `${backendOrigin}/api/market/logo/${encoded}`;
    }
  }
  return `/api/market/logo/${encoded}`;
}

export function getCompanyLogoUrl({
  symbol,
  name,
  isCash = false,
}: {
  symbol: string;
  name?: string | null;
  isCash?: boolean;
}): string | null {
  if (isCash) {
    if (/chase/i.test(String(name || ""))) {
      return buildFirstPartyLogoUrl("JPM");
    }
    return null;
  }

  const normalized = String(symbol || "")
    .trim()
    .toUpperCase();
  // Skip remote logo fetches for CUSIPs, 529 plan IDs (e.g. NHX105509), and OCC option contracts.
  const isStandardPublicTicker =
    /^[A-Z]{1,5}(?:[.-][A-Z]{1,3})?$/.test(normalized) ||
    /^[A-Z0-9&_-]{1,15}\.(?:NS|BO)$/.test(normalized);
  if (!normalized || !isStandardPublicTicker) return null;
  return buildFirstPartyLogoUrl(normalized);
}

function getMarkerGlyph(symbol: string, isCash: boolean): string {
  if (isCash) return "$";
  const cleaned = String(symbol || "")
    .replace(/[^a-z0-9]/gi, "")
    .toUpperCase();
  return cleaned.slice(0, 2) || "•";
}

/** The native symbol mark uses the same glyph and deterministic brand color. */
export function symbolAvatarFallback(symbol: string): { glyph: string; hue: number } {
  return { glyph: getMarkerGlyph(symbol, false), hue: hashText(symbol || "holding") % 360 };
}

/** Authentic brand colors for instant fallback monograms (zero blank white squares). */
const BRAND_MONOGRAM_COLORS: Record<string, { bg: string; fg: string; border: string }> = {
  AAPL: { bg: "#1D1D1F", fg: "#FFFFFF", border: "rgba(255,255,255,0.2)" },
  ABBV: { bg: "#071D49", fg: "#FFFFFF", border: "rgba(7,29,73,0.35)" },
  ABNB: { bg: "#FF5A5F", fg: "#FFFFFF", border: "rgba(255,90,95,0.35)" },
  ADBE: { bg: "#EB1000", fg: "#FFFFFF", border: "rgba(235,16,0,0.35)" },
  AMD: { bg: "#111111", fg: "#FFFFFF", border: "rgba(255,255,255,0.2)" },
  AMZN: { bg: "#FF9900", fg: "#111111", border: "rgba(255,153,0,0.4)" },
  AVGO: { bg: "#CC092F", fg: "#FFFFFF", border: "rgba(204,9,47,0.35)" },
  AXP: { bg: "#016FD0", fg: "#FFFFFF", border: "rgba(1,111,208,0.35)" },
  BA: { bg: "#0039A6", fg: "#FFFFFF", border: "rgba(0,57,166,0.35)" },
  BAC: { bg: "#012169", fg: "#FFFFFF", border: "rgba(1,33,105,0.35)" },
  "BRK.B": { bg: "#1B365D", fg: "#FFFFFF", border: "rgba(27,54,93,0.35)" },
  "BRK-B": { bg: "#1B365D", fg: "#FFFFFF", border: "rgba(27,54,93,0.35)" },
  CAT: { bg: "#FFCD11", fg: "#111111", border: "rgba(255,205,17,0.45)" },
  COST: { bg: "#E31837", fg: "#FFFFFF", border: "rgba(227,24,55,0.35)" },
  CRM: { bg: "#00A1E0", fg: "#FFFFFF", border: "rgba(0,161,224,0.35)" },
  CSCO: { bg: "#049FD9", fg: "#FFFFFF", border: "rgba(4,159,217,0.35)" },
  CVX: { bg: "#0054A4", fg: "#FFFFFF", border: "rgba(0,84,164,0.35)" },
  DIS: { bg: "#0057B8", fg: "#FFFFFF", border: "rgba(0,87,184,0.35)" },
  DUK: { bg: "#007481", fg: "#FFFFFF", border: "rgba(0,116,129,0.35)" },
  GOOG: { bg: "#4285F4", fg: "#FFFFFF", border: "rgba(66,133,244,0.35)" },
  GOOGL: { bg: "#4285F4", fg: "#FFFFFF", border: "rgba(66,133,244,0.35)" },
  GS: { bg: "#4B7BB6", fg: "#FFFFFF", border: "rgba(75,123,182,0.35)" },
  HD: { bg: "#F96302", fg: "#FFFFFF", border: "rgba(249,99,2,0.35)" },
  IBM: { bg: "#0F62FE", fg: "#FFFFFF", border: "rgba(15,98,254,0.35)" },
  INTC: { bg: "#0071C5", fg: "#FFFFFF", border: "rgba(0,113,197,0.35)" },
  IWM: { bg: "#111111", fg: "#FFFFFF", border: "rgba(255,255,255,0.2)" },
  JNJ: { bg: "#D51900", fg: "#FFFFFF", border: "rgba(213,25,0,0.35)" },
  JPM: { bg: "#117ACA", fg: "#FFFFFF", border: "rgba(17,122,202,0.35)" },
  KO: { bg: "#F40009", fg: "#FFFFFF", border: "rgba(244,0,9,0.35)" },
  LLY: { bg: "#D52B1E", fg: "#FFFFFF", border: "rgba(213,43,30,0.35)" },
  MA: { bg: "#EB001B", fg: "#FFFFFF", border: "rgba(235,0,27,0.35)" },
  MCD: { bg: "#DA291C", fg: "#FFC72C", border: "rgba(218,41,28,0.35)" },
  META: { bg: "#0866FF", fg: "#FFFFFF", border: "rgba(8,102,255,0.35)" },
  MSFT: { bg: "#00A4EF", fg: "#FFFFFF", border: "rgba(0,164,239,0.35)" },
  NFLX: { bg: "#E50914", fg: "#FFFFFF", border: "rgba(229,9,20,0.35)" },
  NKE: { bg: "#111111", fg: "#FFFFFF", border: "rgba(255,255,255,0.2)" },
  NVDA: { bg: "#76B900", fg: "#FFFFFF", border: "rgba(118,185,0,0.35)" },
  ORCL: { bg: "#C74634", fg: "#FFFFFF", border: "rgba(199,70,52,0.35)" },
  PEP: { bg: "#004B93", fg: "#FFFFFF", border: "rgba(0,75,147,0.35)" },
  PG: { bg: "#003DA5", fg: "#FFFFFF", border: "rgba(0,61,165,0.35)" },
  PLTR: { bg: "#101113", fg: "#FFFFFF", border: "rgba(255,255,255,0.2)" },
  PYPL: { bg: "#003087", fg: "#FFFFFF", border: "rgba(0,48,135,0.35)" },
  QCOM: { bg: "#3253DC", fg: "#FFFFFF", border: "rgba(50,83,220,0.35)" },
  QQQ: { bg: "#0033A0", fg: "#FFFFFF", border: "rgba(0,51,160,0.35)" },
  SCHD: { bg: "#00A0DF", fg: "#FFFFFF", border: "rgba(0,160,223,0.35)" },
  SPOT: { bg: "#1DB954", fg: "#FFFFFF", border: "rgba(29,185,84,0.35)" },
  SPY: { bg: "#006B54", fg: "#FFFFFF", border: "rgba(0,107,84,0.35)" },
  T: { bg: "#00A8E0", fg: "#FFFFFF", border: "rgba(0,168,224,0.35)" },
  TSLA: { bg: "#CC0000", fg: "#FFFFFF", border: "rgba(204,0,0,0.35)" },
  UBER: { bg: "#000000", fg: "#FFFFFF", border: "rgba(255,255,255,0.2)" },
  UNH: { bg: "#002677", fg: "#FFFFFF", border: "rgba(0,38,119,0.35)" },
  UPS: { bg: "#351C15", fg: "#FFB500", border: "rgba(53,28,21,0.35)" },
  V: { bg: "#1A1F71", fg: "#FFFFFF", border: "rgba(26,31,113,0.35)" },
  VOO: { bg: "#96151D", fg: "#FFFFFF", border: "rgba(150,21,29,0.35)" },
  VTI: { bg: "#96151D", fg: "#FFFFFF", border: "rgba(150,21,29,0.35)" },
  WMT: { bg: "#0071CE", fg: "#FFFFFF", border: "rgba(0,113,206,0.35)" },
  XOM: { bg: "#ED1B2D", fg: "#FFFFFF", border: "rgba(237,27,45,0.35)" },
  ZTS: { bg: "#FF6400", fg: "#FFFFFF", border: "rgba(255,100,0,0.35)" },
};

function getIconStyle(key: string, isCash: boolean): CSSProperties {
  const normalized = String(key || "").trim().toUpperCase();
  if (!isCash && BRAND_MONOGRAM_COLORS[normalized]) {
    const brand = BRAND_MONOGRAM_COLORS[normalized]!;
    return {
      background: brand.bg,
      color: brand.fg,
      borderColor: brand.border,
    };
  }
  const baseHue = isCash ? 145 : hashText(key || "holding") % 360;
  const accentHue = (baseHue + 38) % 360;
  return {
    background: `linear-gradient(140deg, hsla(${baseHue}, 60%, 30%, 0.95), hsla(${accentHue}, 66%, 22%, 0.95))`,
    borderColor: `hsla(${baseHue}, 68%, 60%, 0.28)`,
  };
}

const SIZE_CLASSES = {
  sm: {
    shell: "h-5 w-5",
    image: "h-3.5 w-3.5",
    text: "text-[9px]",
  },
  md: {
    shell: "h-10 w-10 rounded-2xl",
    image: "h-6 w-6",
    text: "text-[12px]",
  },
  lg: {
    shell: "h-11 w-11 rounded-2xl",
    image: "h-7 w-7",
    text: "text-[13px]",
  },
} as const;

export function SymbolAvatar({
  symbol,
  name,
  isCash = false,
  size = "md",
  className,
  logo = true,
  loading = "lazy",
}: {
  symbol: string;
  name?: string | null;
  isCash?: boolean;
  size?: keyof typeof SIZE_CLASSES;
  className?: string;
  /** False for symbols the US logo lookup does not cover, so a bare NSE ticker can never
   * pick up a different US company's logo. */
  logo?: boolean;
  loading?: "lazy" | "eager";
}) {
  const normalizedSymbol = String(symbol || "").trim().toUpperCase();
  const localMark = !isCash && localCompanyMark(normalizedSymbol);
  const lookupSymbol = /^(BRK|BF)\.[AB]$/.test(normalizedSymbol) ? normalizedSymbol.replace(".", "-") : normalizedSymbol;
  const source = logo ? localMark || getCompanyLogoUrl({ symbol: lookupSymbol, name, isCash }) : null;
  const state = useArtworkState(source);
  const markerGlyph = getMarkerGlyph(symbol, isCash);
  const sizeClasses = SIZE_CLASSES[size];
  const isLoaded = Boolean(source && state === "loaded");

  // Arm a stall timeout so slow or blocked artwork cleanly settles to the
  // brand-colored initial without ever leaving an empty placeholder.
  useEffect(() => {
    if (!source || state !== "pending") return;
    const timeoutMs = loading === "eager" ? 5_000 : 8_000;
    const timer = window.setTimeout(() => settleArtwork(source, false), timeoutMs);
    return () => window.clearTimeout(timer);
  }, [loading, source, state]);

  const handleImgRef = (node: HTMLImageElement | null) => {
    if (node && node.complete && state === "pending" && source) {
      settleArtwork(source, node.naturalWidth > 4);
    }
  };

  return (
    <span
      data-symbol-avatar="true"
      data-symbol-artwork={state}
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full border",
        isLoaded
          ? !localMark && DARK_BACKING_LOGO_SYMBOLS.has(normalizedSymbol)
            ? "border-slate-700/60 bg-slate-900"
            : "border-white/25 bg-white shadow-[0_1px_2px_rgba(0,0,0,0.35)]"
          : "font-bold uppercase tracking-wide text-white shadow-[inset_0_1px_1px_rgba(255,255,255,0.18)]",
        sizeClasses.shell,
        sizeClasses.text,
        className,
      )}
      style={!isLoaded ? getIconStyle(normalizedSymbol || name || "holding", isCash) : undefined}
      aria-hidden="true"
    >
      {!isLoaded ? <span>{markerGlyph}</span> : null}
      {source && state !== "fallback" ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          key={source}
          ref={handleImgRef}
          src={source}
          alt=""
          className={cn(
            "object-contain transition-opacity duration-150",
            !isLoaded && "pointer-events-none absolute inset-0 m-auto",
            sizeClasses.image,
            isLoaded ? "opacity-100" : "opacity-0",
          )}
          loading={loading}
          decoding="async"
          referrerPolicy="no-referrer"
          onLoad={event => settleArtwork(source, event.currentTarget.naturalWidth > 4)}
          onError={() => settleArtwork(source, false)}
        />
      ) : null}
    </span>
  );
}
