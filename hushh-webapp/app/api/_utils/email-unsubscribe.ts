import type { NextRequest } from "next/server";

const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 30;
const RATE_LIMIT_MAX_BUCKETS = 2048;
const DEFAULT_TRUSTED_PROXY_HOPS = 1;

const rateLimitBuckets = new Map<string, { count: number; resetAt: number }>();

export function resetEmailUnsubscribeRateLimitForTests(): void {
  rateLimitBuckets.clear();
}

export function resolveTrustedProxyHops(): number {
  const raw = String(
    process.env.EMAIL_UNSUBSCRIBE_TRUSTED_PROXY_HOPS ?? "",
  ).trim();
  if (!raw) {
    return DEFAULT_TRUSTED_PROXY_HOPS;
  }
  if (!/^\d+$/.test(raw)) {
    return DEFAULT_TRUSTED_PROXY_HOPS;
  }
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 8
    ? parsed
    : DEFAULT_TRUSTED_PROXY_HOPS;
}

/**
 * Extract the edge-attested visitor IP behind Google Cloud External HTTPS Load
 * Balancer -> Cloud Run (`<client-ip>, <gclb-ip>`, 1 trusted proxy hop by
 * default) so shared GCLB egress IPs never bucket all visitors together and
 * caller-prepended `X-Forwarded-For` prefixes cannot spoof rate-limit buckets.
 */
export function clientIpKey(request: NextRequest): string {
  const forwarded = request.headers.get("x-forwarded-for") || "";
  const parts = forwarded
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length > 0) {
    const hopOffset = resolveTrustedProxyHops();
    const index = Math.max(0, parts.length - 1 - hopOffset);
    return parts[index]!.slice(0, 64);
  }
  return (request.headers.get("x-real-ip") || "anonymous").trim().slice(0, 64);
}

export function checkEmailUnsubscribeRateLimit(
  request: NextRequest,
  method: "GET" | "POST",
): boolean {
  const now = Date.now();
  const key = `${method}:${clientIpKey(request)}`;
  const existing = rateLimitBuckets.get(key);
  if (existing && existing.resetAt > now) {
    if (existing.count >= RATE_LIMIT_MAX_REQUESTS) {
      return false;
    }
    existing.count += 1;
    return true;
  }
  if (rateLimitBuckets.size >= RATE_LIMIT_MAX_BUCKETS) {
    for (const [k, entry] of rateLimitBuckets.entries()) {
      if (entry.resetAt <= now) {
        rateLimitBuckets.delete(k);
      }
      if (rateLimitBuckets.size < RATE_LIMIT_MAX_BUCKETS) break;
    }
    if (rateLimitBuckets.size >= RATE_LIMIT_MAX_BUCKETS) {
      const oldestKey = rateLimitBuckets.keys().next().value;
      if (oldestKey) rateLimitBuckets.delete(oldestKey);
    }
  }
  rateLimitBuckets.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
  return true;
}
