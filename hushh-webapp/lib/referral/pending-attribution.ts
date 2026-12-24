/**
 * The opaque attribution id, held across sign-in, cross-host hops, and
 * in-app-browser to system-browser handoffs.
 *
 * Only the server-issued opaque id and its local expiry are stored -- never
 * the referral slug and never anything about the referrer. Losing it costs the
 * person nothing (they arrive unattributed), and copying it buys nothing
 * because binding requires an authenticated session and the server enforces
 * first-eligible-attribution-wins plus anti-self-referral rules.
 */

const STORAGE_KEY = "hushh.one.pendingReferralAttribution";
export const PENDING_ATTRIBUTION_COOKIE_NAME = "hussh_pending_attribution";
export const PENDING_ATTRIBUTION_QUERY_PARAM = "att";
/** Mirrors the default 30-day server attribution policy window. */
export const DEFAULT_PENDING_ATTRIBUTION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const OPAQUE_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

interface StoredPendingAttribution {
  id: string;
  expiresAt: number;
}

export function sanitizePendingAttributionId(raw: string | null | undefined): string | null {
  const value = String(raw || "").trim();
  if (!value || !OPAQUE_ID_PATTERN.test(value)) return null;
  return value;
}

/**
 * Resolve a shared registrable cookie domain for canonical hussh/hushh hosts so
 * non-sensitive attribution survives subdomain hops (for example www.hussh.si ->
 * one.hussh.si). Returns null on localhost, IP addresses, or preview hosts so
 * those stay host-only.
 */
export function resolveSharedAttributionCookieDomain(hostname?: string | null): string | null {
  const host = String(hostname || "").trim().toLowerCase().replace(/:\d+$/, "");
  if (!host) return null;
  if (host === "hussh.si" || host.endsWith(".hussh.si")) return ".hussh.si";
  if (host === "hushh.ai" || host.endsWith(".hushh.ai")) return ".hushh.ai";
  if (host === "hussh.ai" || host.endsWith(".hussh.ai")) return ".hussh.ai";
  return null;
}

export function readBrowserCookie(name: string): string | null {
  if (typeof document === "undefined") return null;
  try {
    const raw = document.cookie || "";
    if (!raw) return null;
    const prefix = `${name}=`;
    for (const part of raw.split(";")) {
      const trimmed = part.trim();
      if (trimmed.startsWith(prefix)) {
        const value = trimmed.slice(prefix.length);
        return value ? decodeURIComponent(value) : null;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function writeBrowserCookie(
  name: string,
  value: string,
  maxAgeSeconds: number,
): boolean {
  if (typeof document === "undefined") return false;
  try {
    const encoded = encodeURIComponent(value);
    const secure =
      typeof window !== "undefined" && window.location?.protocol === "https:"
        ? "; Secure"
        : "";
    const domain =
      typeof window !== "undefined"
        ? resolveSharedAttributionCookieDomain(window.location?.hostname)
        : null;
    const domainAttr = domain ? `; Domain=${domain}` : "";
    const maxAge = Math.max(0, Math.floor(maxAgeSeconds));
    document.cookie = `${name}=${encoded}; Path=/; Max-Age=${maxAge}; SameSite=Lax${secure}${domainAttr}`;
    return readBrowserCookie(name) === value;
  } catch {
    return false;
  }
}

export function clearBrowserCookie(name: string): void {
  if (typeof document === "undefined") return;
  try {
    const secure =
      typeof window !== "undefined" && window.location?.protocol === "https:"
        ? "; Secure"
        : "";
    // Clear both host-only and shared-domain variants so stale values never shadow fresh ones.
    document.cookie = `${name}=; Path=/; Max-Age=0; SameSite=Lax${secure}`;
    const domain =
      typeof window !== "undefined"
        ? resolveSharedAttributionCookieDomain(window.location?.hostname)
        : null;
    if (domain) {
      document.cookie = `${name}=; Path=/; Max-Age=0; SameSite=Lax${secure}; Domain=${domain}`;
    }
  } catch {
    // Ignore cookie teardown errors in restricted browser contexts.
  }
}

function parseStoredValue(raw: string | null): { id: string; expiresAt: number | null } | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Partial<StoredPendingAttribution>;
      const id = sanitizePendingAttributionId(parsed.id);
      if (!id) return null;
      const expiresAt =
        typeof parsed.expiresAt === "number" && Number.isFinite(parsed.expiresAt)
          ? parsed.expiresAt
          : null;
      return { id, expiresAt };
    } catch {
      return null;
    }
  }

  // Cookie format: `<id>|<expiresAt>`
  if (trimmed.includes("|")) {
    const [rawId, rawExpires] = trimmed.split("|", 2);
    const id = sanitizePendingAttributionId(rawId);
    const expiresAt = Number(rawExpires);
    if (!id || !Number.isFinite(expiresAt)) return null;
    return { id, expiresAt };
  }

  // Legacy plain opaque id written before local expiry envelopes existed.
  const id = sanitizePendingAttributionId(trimmed);
  return id ? { id, expiresAt: null } : null;
}

function isExpired(expiresAt: number | null, nowMs: number): boolean {
  return expiresAt !== null && expiresAt <= nowMs;
}

function readFromStorage(storage: Storage | undefined, nowMs: number): { id: string | null; expired: boolean } {
  if (!storage) return { id: null, expired: false };
  try {
    const parsed = parseStoredValue(storage.getItem(STORAGE_KEY));
    if (!parsed) return { id: null, expired: false };
    if (isExpired(parsed.expiresAt, nowMs)) {
      return { id: null, expired: true };
    }
    return { id: parsed.id, expired: false };
  } catch {
    return { id: null, expired: false };
  }
}

export function rememberPendingAttribution(
  attributionId: string,
  options?: { ttlMs?: number; nowMs?: number },
): boolean {
  const value = sanitizePendingAttributionId(attributionId);
  if (!value) return false;
  const nowMs = options?.nowMs ?? Date.now();
  const ttlMs =
    typeof options?.ttlMs === "number" && Number.isFinite(options.ttlMs) && options.ttlMs > 0
      ? options.ttlMs
      : DEFAULT_PENDING_ATTRIBUTION_TTL_MS;
  const expiresAt = nowMs + ttlMs;
  const serialized = JSON.stringify({ id: value, expiresAt } satisfies StoredPendingAttribution);

  let stored = false;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEY, serialized);
      stored = true;
    } catch {
      // Private mode or full quota: fall through to sessionStorage and cookie.
    }
    try {
      window.sessionStorage.setItem(STORAGE_KEY, serialized);
      stored = true;
    } catch {
      // Fall through to cookie.
    }
  }

  if (writeBrowserCookie(PENDING_ATTRIBUTION_COOKIE_NAME, `${value}|${expiresAt}`, ttlMs / 1000)) {
    stored = true;
  }

  return stored;
}

export function readPendingAttribution(nowMs: number = Date.now()): string | null {
  if (typeof window === "undefined") return null;

  let sawExpired = false;
  for (const storage of [
    (() => {
      try {
        return window.localStorage;
      } catch {
        return undefined;
      }
    })(),
    (() => {
      try {
        return window.sessionStorage;
      } catch {
        return undefined;
      }
    })(),
  ]) {
    const result = readFromStorage(storage, nowMs);
    if (result.id) return result.id;
    if (result.expired) sawExpired = true;
  }

  const cookieParsed = parseStoredValue(readBrowserCookie(PENDING_ATTRIBUTION_COOKIE_NAME));
  if (cookieParsed) {
    if (isExpired(cookieParsed.expiresAt, nowMs)) {
      sawExpired = true;
    } else {
      return cookieParsed.id;
    }
  }

  if (sawExpired) {
    clearPendingAttribution();
  }
  return null;
}

export function clearPendingAttribution(): void {
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Ignore storage access errors.
    }
    try {
      window.sessionStorage.removeItem(STORAGE_KEY);
    } catch {
      // Ignore storage access errors.
    }
  }
  clearBrowserCookie(PENDING_ATTRIBUTION_COOKIE_NAME);
}
