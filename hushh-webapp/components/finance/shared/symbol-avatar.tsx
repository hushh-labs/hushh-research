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
  if (!normalized || !/^[A-Z0-9][A-Z0-9.-]{0,15}$/.test(normalized)) return null;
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

function getIconStyle(key: string, isCash: boolean): CSSProperties {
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
  const isFallback = !source || state === "fallback";
  const isLoaded = Boolean(source && state === "loaded");

  // Only arm a stall timeout for eager images. Browser `loading="lazy"` intentionally
  // defers offscreen fetches until scroll; timing them out from mount kills below-the-fold logos.
  useEffect(() => {
    if (!source || state !== "pending" || loading !== "eager") return;
    const timer = window.setTimeout(() => settleArtwork(source, false), 8_000);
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
          : isFallback
            ? "font-bold uppercase tracking-wide text-white shadow-[inset_0_1px_1px_rgba(255,255,255,0.18)]"
            : "border-border/50 bg-muted/60",
        sizeClasses.shell,
        sizeClasses.text,
        className,
      )}
      style={isFallback ? getIconStyle(symbol || name || "holding", isCash) : undefined}
      aria-hidden="true"
    >
      {isFallback ? <span>{markerGlyph}</span> : null}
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
