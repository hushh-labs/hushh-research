"use client";

import { mailDisplayLabel } from "@/lib/copy/mail-terminology";

type ConsentDisplayInput = {
  scope?: string | null;
  scopeDescription?: string | null;
  reason?: string | null;
  additionalAccessSummary?: string | null;
  kind?: string | null;
  isScopeUpgrade?: boolean | null;
  existingGrantedScopes?: string[] | null;
};

type ConsentRequesterLabelInput = {
  requesterLabel?: string | null;
  counterpartLabel?: string | null;
  developer?: string | null;
  counterpartEmail?: string | null;
  counterpartSecondaryLabel?: string | null;
  counterpartId?: string | null;
  agentId?: string | null;
};

const UUID_LIKE_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function firstNonEmptyLabel(values: Array<string | null | undefined>): string | null {
  for (const value of values) {
    const text = String(value || "").trim();
    if (text) return text;
  }
  return null;
}

function isTechnicalRequesterIdentity(value: string | null | undefined): boolean {
  const normalized = String(value || "").trim();
  if (!normalized) return false;
  if (normalized.toLowerCase().startsWith("ria:")) return true;
  if (UUID_LIKE_PATTERN.test(normalized)) return true;
  if (!normalized.includes("@") && !normalized.includes(" ") && normalized.length >= 20) {
    return true;
  }
  return false;
}

const STRUCTURAL_SCOPE_SEGMENT =
  /^_?(?:entities|items|\*|as_of|updated_at|created_at|recorded_at|observed_at|captured_at|schema_version)$/i;

export function humanizeConsentScope(scope: string | null | undefined): string {
  const normalized = String(scope || "").trim();
  if (!normalized) return "Consent request";

  const attrMatch = normalized.match(/^attr\.([a-zA-Z0-9_]+)(?:\.(.*))?$/);
  if (attrMatch?.[1]) {
    const domain = attrMatch[1].replace(/_/g, " ");
    // The memory's own structure (`entities`, `_entities`, `items`, `_items`,
    // a wildcard) names containers, not what a person shares; kept in, a
    // scope read "Professional Work Preferences Entities  Entities
    // Observations  Items" in the Feed and "Saved Places Locations Items
    // Longitude" on a chat card.
    const tail = String(attrMatch[2] || "")
      .split(".")
      .filter((segment) => segment && !STRUCTURAL_SCOPE_SEGMENT.test(segment))
      .join(".")
      .trim();
    if (!tail || tail === "*") {
      return mailDisplayLabel(`${domain.replace(/\b\w/g, (char) => char.toUpperCase())} data`);
    }
    return mailDisplayLabel(`${domain} ${tail}`
      .replace(/[._]/g, " ")
      .replace(/\b\w/g, (char) => char.toUpperCase()));
  }

  if (normalized === "vault.owner") return "Full vault access";
  if (normalized === "pkm.read") return "Personal memory access";
  if (normalized === "pkm.write") return "Personal memory updates";

  return mailDisplayLabel(normalized
    .replace(/[._]/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase()));
}

/**
 * Strips internal consent governance jargon (such as "Personal agent standing
 * read (Nav-governed)") into a crisp 1-line plain-English explanation.
 */
export function humanizeConsentDescription(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower.includes("personal agent standing read") && lower.includes("revoked")) {
    return "One no longer has automatic access to read your private memory.";
  }
  if (lower.includes("personal agent standing read")) {
    return "One can read your private memory when you ask.";
  }
  if (lower.includes("personal agent location live view")) {
    return "One can check your live location when you ask.";
  }
  const cleaned = trimmed
    .replace(/\s*\(\s*nav-governed\s*\)/gi, "")
    .replace(/\s*\(\s*owner re-approved\s*\)/gi, "")
    .replace(/\bstanding read\b/gi, "memory access")
    .replace(/\s{2,}/g, " ")
    .trim();
  return cleaned || null;
}

export function resolveConsentSupportingCopy(input: ConsentDisplayInput): string {
  if (input.additionalAccessSummary) {
    return humanizeConsentDescription(input.additionalAccessSummary) ?? input.additionalAccessSummary;
  }
  if (input.scopeDescription) {
    return humanizeConsentDescription(input.scopeDescription) ?? input.scopeDescription;
  }
  if (input.reason) return humanizeConsentDescription(input.reason) ?? input.reason;
  if (input.kind === "invite") return "Invitation waiting for investor approval.";
  if (input.isScopeUpgrade && (input.existingGrantedScopes?.length || 0) > 0) {
    return "Additional access is requested beyond what is already approved.";
  }
  return humanizeConsentScope(input.scope);
}

export function resolveCompactConsentSummary(input: ConsentDisplayInput): string {
  if (input.kind === "invite") return "Relationship request pending review.";
  if (input.isScopeUpgrade) return "Additional access request pending review.";
  return humanizeConsentScope(input.scope);
}

/**
 * The first candidate that actually names a person, or `null` when none does.
 *
 * Split out of `resolveConsentRequesterLabel` so notification copy can share the
 * exact same ladder and technical-identity filter while supplying its own
 * terminal fallback ("Someone" reads correctly in a sentence; "Requester" does
 * not). One ladder, two endings — rather than a second hand-rolled `||` chain,
 * which is how the connection-request toast ended up rendering "Someone" even
 * when a name was available. See issue #5422.
 *
 * Returning `null` rather than a placeholder is the point: it lets the caller
 * distinguish "we have no name" from "the name is literally that placeholder".
 */
export function resolveRequesterDisplayName(
  input: ConsentRequesterLabelInput
): string | null {
  return firstNonEmptyLabel(
    [
      input.requesterLabel,
      input.counterpartLabel,
      input.developer,
      input.counterpartEmail,
      input.counterpartSecondaryLabel,
    ].filter((value) => !isTechnicalRequesterIdentity(value))
  );
}

export function resolveConsentRequesterLabel(
  input: ConsentRequesterLabelInput
): string {
  const rawAgent = String(input.agentId || input.counterpartId || input.requesterLabel || "")
    .trim()
    .toLowerCase();
  if (rawAgent === "personal_agent") {
    return "Agent One";
  }

  const friendlyLabel = resolveRequesterDisplayName(input);
  if (friendlyLabel) {
    if (friendlyLabel.trim().toLowerCase() === "personal_agent") {
      return "Agent One";
    }
    return friendlyLabel;
  }

  if (
    String(input.agentId || "").trim().toLowerCase().startsWith("ria:") ||
    isTechnicalRequesterIdentity(input.counterpartId)
  ) {
    return "Connected advisor";
  }

  return (
    firstNonEmptyLabel([
      input.counterpartId,
      input.agentId,
    ]) || "Requester"
  );
}
