/**
 * What One noticed in the owner's receipts and provider mail.
 *
 * The backend reads the evidence and a model decides whether anything deserves
 * attention; the server validates every quote, number and reference before it
 * answers. This module is the device's side: it strictly parses that answer,
 * chooses which saved receipts to send (ordinary code, bounded), decides when a
 * check is worth running again, and keeps findings bound to one mailbox.
 * Nothing here cancels, pays or changes a mailbox.
 */
import { DurableResourceError } from "@/lib/services/durable-resource-error";

export const NOTICE_KINDS = ["plan_review", "inactive_plan", "refund_followup", "possible_duplicate", "price_rise"] as const;
export type NoticeKind = (typeof NOTICE_KINDS)[number];
export const EVIDENCE_ROLES = ["paid", "provider_notice", "announcement", "refund_promise", "refund_confirmation", "cancellation", "charge", "agreement"] as const;
export type EvidenceRole = (typeof EVIDENCE_ROLES)[number];
export type FactValue = string | number | boolean | null;

export const NOTICE_LIMITS = { keys: 40, providers: 8, perProvider: 5, findings: 8, resolved: 20, cancellations: 16, evidence: 8, plans: 12, lookbackDays: 240 } as const;

export interface NoticeEvidence {
  evidenceId: string;
  openKey: string;
  role: EvidenceRole;
  quote: string;
  on: string;
  subject: string;
  from: string;
  domain: string;
}

export interface NoticePlan {
  label: string;
  domain: string;
  category: string;
  period: "monthly" | "yearly" | "unknown";
  amountMinor: number;
  currency: string;
  evidenceId: string;
  openKey: string;
  paidOn: string;
}

export interface NoticeFinding {
  id: string;
  kind: NoticeKind;
  headline: string;
  reason: string;
  /** "question" is a weaker clue: the card asks, and never claims. */
  strength: "clear" | "question";
  provider: { name: string; domain: string } | null;
  action: { id: string; label: string };
  evidence: NoticeEvidence[];
  plans: NoticePlan[];
  facts: Record<string, FactValue>;
  /** Who said it, and when: set for a provider's own usage statement. */
  attribution: { by: string; on: string; statement: string; evidenceId: string | null } | null;
  score: number;
  generatedAt: string;
}

export interface ResolvedNotice {
  priorId: string;
  headline: string;
  evidence: NoticeEvidence;
  at: string;
}

export interface ProviderCancellation {
  domain: string;
  on: string;
  subject: string;
  evidenceId: string;
  openKey: string;
}

export interface NoticeState {
  findings: NoticeFinding[];
  resolved: ResolvedNotice[];
  cancellations: ProviderCancellation[];
  /** When the last successful check finished. */
  checkedAt: string | null;
  /** Which saved receipts that check covered. */
  digest: string | null;
  model: string | null;
  coverage: { providers: number; messages: number } | null;
}

export function emptyNotice(): NoticeState {
  return { findings: [], resolved: [], cancellations: [], checkedAt: null, digest: null, model: null, coverage: null };
}

// ---- strict parsing (device storage and server answers share it) -------------------------------

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const URLISH = /https?:\/\/|www\.|[\w.+-]+@[\w-]+\.[\w.-]+/i;
const bad = (): never => { throw new DurableResourceError("schema_invalid", "schema", "A Mail finding has an unexpected shape."); };
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown, max: number, min = 0): string => (typeof v === "string" && v.length >= min && v.length <= max ? v : bad());
const text = (v: unknown, max: number, min = 1): string => { const value = str(v, max, min); return URLISH.test(value) ? bad() : value; };
const day = (v: unknown): string => (typeof v === "string" && ISO_DAY.test(v) ? v : bad());
const stamp = (v: unknown): string => (typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v)) ? v : bad());
const minor = (v: unknown): number => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= 1e12 ? v : bad());
const arr = (v: unknown, max: number): unknown[] => (Array.isArray(v) && v.length <= max ? v : bad());
const oneOf = <T extends string>(v: unknown, values: readonly T[]): T => (typeof v === "string" && (values as readonly string[]).includes(v) ? (v as T) : bad());

export function parseEvidence(value: unknown): NoticeEvidence {
  if (!isObj(value)) return bad();
  return {
    evidenceId: str(value.evidenceId ?? value.evidence_id, 80, 8),
    openKey: str(value.openKey ?? value.open_key, 340, 8),
    role: oneOf(value.role, EVIDENCE_ROLES),
    quote: str(value.quote, 400, 6),
    on: day(value.on),
    subject: str(value.subject, 160),
    from: str(value.from, 60),
    domain: str(value.domain, 120),
  };
}

function parseCancellation(value: unknown): ProviderCancellation {
  if (!isObj(value)) return bad();
  return {
    domain: str(value.domain, 120, 3), on: day(value.on), subject: str(value.subject, 160),
    evidenceId: str(value.evidenceId ?? value.evidence_id, 80, 8), openKey: str(value.openKey ?? value.open_key, 340, 8),
  };
}

function parsePlan(value: unknown): NoticePlan {
  if (!isObj(value)) return bad();
  return {
    label: text(value.label, 60), domain: str(value.domain, 120, 3), category: str(value.category, 40),
    period: oneOf(value.period, ["monthly", "yearly", "unknown"] as const),
    amountMinor: minor(value.amountMinor ?? value.amount_minor), currency: str(value.currency, 3, 1),
    evidenceId: str(value.evidenceId ?? value.evidence_id, 80, 8), openKey: str(value.openKey ?? value.open_key, 340, 8),
    paidOn: day(value.paidOn ?? value.paid_on),
  };
}

export function parseFinding(value: unknown): NoticeFinding {
  if (!isObj(value)) return bad();
  const facts: Record<string, FactValue> = {};
  if (isObj(value.facts)) {
    for (const [key, item] of Object.entries(value.facts).slice(0, 24)) {
      if (item === null || typeof item === "string" || typeof item === "number" || typeof item === "boolean") facts[str(key, 40, 1)] = typeof item === "string" ? str(item, 200) : item;
      else bad();
    }
  }
  const attribution = value.attribution === null || value.attribution === undefined ? null : (() => {
    if (!isObj(value.attribution)) return bad();
    const a = value.attribution;
    const evidenceId = a.evidenceId ?? a.evidence_id;
    return { by: text(a.by, 60), on: day(a.on), statement: str(a.statement, 400, 6), evidenceId: evidenceId === null || evidenceId === undefined ? null : str(evidenceId, 80, 8) };
  })();
  const provider = value.provider === null || value.provider === undefined ? null : (() => {
    if (!isObj(value.provider)) return bad();
    return { name: text(value.provider.name, 60), domain: str(value.provider.domain, 120, 3) };
  })();
  const action = isObj(value.action) ? { id: str(value.action.id, 30, 3), label: text(value.action.label, 30) } : bad();
  const generatedAt = stamp(value.generatedAt ?? value.generated_at);
  return {
    id: str(value.id, 80, 8), kind: oneOf(value.kind, NOTICE_KINDS),
    headline: text(value.headline, 90, 6), reason: text(value.reason, 200, 10),
    strength: oneOf(value.strength, ["clear", "question"] as const),
    provider, action,
    evidence: arr(value.evidence, NOTICE_LIMITS.evidence).map(parseEvidence),
    plans: arr(value.plans ?? [], NOTICE_LIMITS.plans).map(parsePlan),
    facts, attribution, score: typeof value.score === "number" && Number.isFinite(value.score) ? value.score : 0,
    generatedAt,
  };
}

/** The saved part of the tracking document. A document saved before this existed has none, which is empty. */
export function parseNoticeState(value: unknown): NoticeState {
  if (value === undefined || value === null) return emptyNotice();
  if (!isObj(value)) return bad();
  return {
    findings: arr(value.findings, NOTICE_LIMITS.findings).map(parseFinding),
    resolved: arr(value.resolved, NOTICE_LIMITS.resolved).map((raw) => {
      if (!isObj(raw)) return bad();
      return { priorId: str(raw.priorId, 80, 8), headline: text(raw.headline, 90, 6), evidence: parseEvidence(raw.evidence), at: stamp(raw.at) };
    }),
    cancellations: arr(value.cancellations, NOTICE_LIMITS.cancellations).map(parseCancellation),
    checkedAt: value.checkedAt === null ? null : stamp(value.checkedAt),
    digest: value.digest === null ? null : str(value.digest, 40, 4),
    model: value.model === null ? null : str(value.model, 80),
    coverage: value.coverage === null ? null : (isObj(value.coverage) ? { providers: minor(value.coverage.providers), messages: minor(value.coverage.messages) } : bad()),
  };
}

// ---- which saved receipts to ask about ---------------------------------------------------------------

// ---- showing findings ------------------------------------------------------------------------------------
