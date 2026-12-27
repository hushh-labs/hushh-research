// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

/**
 * Canonical Wiki Autowriter contract (26.12.2 Slice 4).
 *
 * Unifies domain knowledge updates (identity, location, KYC, chat onboarding,
 * mail receipts, calendar, finance) onto a single confidence-gated, encrypted
 * Personal Wiki + PKM writer boundary without disturbing existing encrypted
 * domain records. Device-local visual preferences (theme, accent, haptics)
 * strictly remain in the client preference store and never write here.
 */

import { findSecretSpans } from "@/lib/pkm/secret-patterns";

/** Authentication material and payment cards belong in Vault & Secrets. */
const protectedSpans = (text: string) => findSecretSpans(text).filter(({ pattern }) =>
  pattern.kind === "credential" || pattern.kind === "card_security_code" || pattern.kind === "card_number");

export function hasWikiCredential(text: string): boolean {
  return protectedSpans(text).length > 0;
}

/** Keep adjacent facts. Remove the label too so the redaction itself cannot look like a password. */
export function wikiChatSource(text: string): string {
  const spans = protectedSpans(text);
  if (!spans.length) return text.trim();
  let from = 0;
  const fragments: string[] = [];
  for (const span of spans) {
    fragments.push(text.slice(from, Math.max(from, span.matchStart)));
    from = span.end;
  }
  fragments.push(text.slice(from));
  return fragments.join(" ").trim();
}

export type WikiAutowriterDomain =
  | "identity"
  | "location"
  | "kyc"
  | "onboarding"
  | "mail_receipts"
  | "calendar"
  | "finance"
  | "chat_memory";

export interface CanonicalWikiFactInput {
  domain: WikiAutowriterDomain;
  statement: string;
  summary?: string;
  sourceLabel: string;
  /** Semantic confidence [0..1]; only facts >= 0.72 auto-stage unless explicit. */
  confidence: number;
  explicitOwnerAsk?: boolean;
  observedAtIso?: string;
}

export interface CanonicalWikiBatchResult {
  accepted: CanonicalWikiFactInput[];
  droppedLowConfidence: number;
  deduplicated: number;
}

export const WIKI_AUTOWRITER_MIN_CONFIDENCE = 0.72;

const EXPLICIT_REMEMBER_CUE =
  /\b(remember\s+(that|this|i|my)|save\s+(that|this)\s+to\s+(my\s+)?(memory|wiki|notes)|keep\s+in\s+mind|note\s+that\s+i)\b/i;

/** Detects when the owner explicitly asks One to persist a fact immediately. */
export function hasExplicitMemoryAsk(text: string): boolean {
  return EXPLICIT_REMEMBER_CUE.test(text);
}

/** Normalizes statement text for cross-source deduplication (Markdown bullets vs claims). */
export function normalizeWikiStatement(raw: string): string {
  return raw
    .replace(/^[-*+]\s+/, "")
    .replace(/[`*_~]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Filters and deduplicates candidate domain facts before committing to the
 * encrypted wiki layer. Prevents noisy duplicate claims and low-confidence guesses.
 */
export function prepareCanonicalWikiFacts(
  inputs: readonly CanonicalWikiFactInput[],
  existingMarkdownBody = "",
): CanonicalWikiBatchResult {
  const existingLines = new Set(
    existingMarkdownBody
      .split(/\r?\n/)
      .map((line) => normalizeWikiStatement(line))
      .filter(Boolean),
  );
  const seen = new Set<string>(existingLines);
  const accepted: CanonicalWikiFactInput[] = [];
  let droppedLowConfidence = 0;
  let deduplicated = 0;

  for (const item of inputs) {
    const trimmed = item.statement.replace(/\s+/g, " ").trim();
    if (!trimmed || [trimmed, item.summary, item.sourceLabel].some(value => value && hasWikiCredential(value))) continue;
    const key = normalizeWikiStatement(trimmed);
    if (!key) continue;
    if (!Number.isFinite(item.confidence) || item.confidence < 0 || item.confidence > 1 ||
      (!item.explicitOwnerAsk && item.confidence < WIKI_AUTOWRITER_MIN_CONFIDENCE)) {
      droppedLowConfidence += 1;
      continue;
    }
    if (seen.has(key)) {
      deduplicated += 1;
      continue;
    }
    seen.add(key);
    accepted.push({
      ...item,
      statement: trimmed,
      observedAtIso: item.observedAtIso ?? new Date().toISOString(),
    });
  }

  return { accepted, droppedLowConfidence, deduplicated };
}

/**
 * Removes claim records whose plain text is already printed verbatim in a
 * wiki page's Markdown body, eliminating duplicate text + accordion repeats.
 */
export function filterNonDuplicateWikiClaims<T extends { statement: string }>(
  claims: readonly T[],
  markdownBody: string,
  formatPlain: (statement: string) => string = (value) => value,
): T[] {
  if (claims.length === 0) return [];
  const normalizedBody = normalizeWikiStatement(markdownBody);
  const bodyLines = new Set(
    markdownBody
      .split(/\r?\n/)
      .map((line) => normalizeWikiStatement(line))
      .filter(Boolean),
  );
  const seen = new Set<string>();
  return claims.filter((claim) => {
    const clean = normalizeWikiStatement(formatPlain(claim.statement));
    if (!clean || seen.has(clean)) return false;
    seen.add(clean);
    if (bodyLines.has(clean)) return false;
    if (clean.length >= 16 && normalizedBody.includes(clean)) return false;
    return true;
  });
}

/**
 * Formats an optional leading TLDR callout consistently across Markdown reports
 * and Personal Wiki pages.
 */
export function extractLeadingTldr(summary: string | null | undefined, body: string): string | null {
  const trimmedSummary = (summary ?? "").trim();
  if (trimmedSummary) return trimmedSummary;
  const match = body.match(/^\s*\*\*TL;?DR:?\*\*\s*(.+)$/im);
  return match?.[1]?.trim() || null;
}
