"use client";

import { useState, type CSSProperties } from "react";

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

const localCompanyMarks = new Map([
  ["IBM", "/brand/email-domains/ibm.png"],
  ["ET", "/brand/holdings/energy-transfer.png"],
]);

function hashText(value: string): number {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) >>> 0;
  }
  return hash;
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
      return "https://financialmodelingprep.com/image-stock/JPM.png";
    }
    return null;
  }

  const normalized = String(symbol || "")
    .trim()
    .toUpperCase();
  if (!normalized) return null;
  return `https://financialmodelingprep.com/image-stock/${encodeURIComponent(normalized)}.png`;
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
}: {
  symbol: string;
  name?: string | null;
  isCash?: boolean;
  size?: keyof typeof SIZE_CLASSES;
  className?: string;
  /** False for symbols the US logo lookup does not cover, so a bare NSE ticker can never
   * pick up a different US company's logo. */
  logo?: boolean;
}) {
  const normalizedSymbol = String(symbol || "").trim().toUpperCase();
  const needsDarkLogoBacking = DARK_BACKING_LOGO_SYMBOLS.has(normalizedSymbol);
  const logoUrl = logo ? getCompanyLogoUrl({ symbol, name, isCash }) : null;
  const secondary = logo && !isCash ? localCompanyMarks.get(symbol.trim().toUpperCase()) : undefined;
  const markerGlyph = getMarkerGlyph(symbol, isCash);
  return <SymbolArtwork key={JSON.stringify([logoUrl, secondary])} primary={logoUrl}
    secondary={secondary} darkBacking={needsDarkLogoBacking} glyph={markerGlyph} iconStyle={getIconStyle(symbol || name || "holding", isCash)}
    size={size} className={className} />;
}

function SymbolArtwork({ primary, secondary, darkBacking, glyph, iconStyle, size, className }: {
  primary: string | null;
  secondary?: string;
  darkBacking: boolean;
  glyph: string;
  iconStyle: CSSProperties;
  size: keyof typeof SIZE_CLASSES;
  className?: string;
}) {
  const [loaded, setLoaded] = useState<string | null>(null);
  const [failed, setFailed] = useState<string[]>([]);
  const source = primary && !failed.includes(primary) ? primary
    : secondary && !failed.includes(secondary) ? secondary : null;
  const showLogo = source !== null && loaded === source;
  const sizeClasses = SIZE_CLASSES[size];

  return (
    <span
      data-symbol-avatar="true"
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full border",
        showLogo
          ? darkBacking && source === primary
            ? "border-slate-700/60 bg-slate-900"
            : "border-white/25 bg-white shadow-[0_1px_2px_rgba(0,0,0,0.35)]"
          : "text-white/85 shadow-[inset_0_1px_1px_rgba(255,255,255,0.18)]",
        sizeClasses.shell,
        sizeClasses.text,
        !showLogo
          ? "font-bold uppercase tracking-wide"
          : undefined,
        className,
      )}
      style={showLogo ? undefined : iconStyle}
      aria-hidden="true"
    >
      {!showLogo && <span>{glyph}</span>}
      {source ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          key={source}
          src={source}
          alt=""
          className={cn("absolute object-contain", sizeClasses.image, !showLogo && "opacity-0")}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onLoad={(event) => {
            if (event.currentTarget.naturalWidth > 0) setLoaded(source);
            else setFailed(previous => [...previous, source]);
          }}
          onError={() => setFailed(previous => [...previous, source])}
        />
      ) : null}
    </span>
  );
}
