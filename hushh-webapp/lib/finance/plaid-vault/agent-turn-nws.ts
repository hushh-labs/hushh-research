import { PkmDomainResourceService } from "@/lib/pkm/pkm-domain-resource";
import { CacheService, CACHE_KEYS } from "@/lib/services/cache-service";
import { KaiHistoryService, type SavedAnalysisDecision } from "@/lib/services/finance-history-service";
import { selectProfileFromFinancialDomain } from "@/lib/services/finance-profile-service";
import { PersonalKnowledgeModelService } from "@/lib/services/personal-knowledge-model-service";
import { getInvestingPersona } from "@/lib/finance/investing-persona";
import { derivePortfolioRiskBucket } from "@/lib/finance/portfolio-risk";
import { summarizePortfolioSnapshot } from "@/lib/finance/portfolio-snapshot-summary";
import { readFinancialNws } from "./nws-financial-report";
import { buildAgentTurnPlaidPosture } from "./plaid-chat-client-tools";
import type { FinancialDomain } from "./types";

export type AgentTurnInvestorPersona = "aggressive" | "balanced" | "conservative" | "mixed";

export interface AgentTurnSavedStockVerdict {
  decision: "BUY" | "HOLD" | "SELL";
  summary?: string;
  updated_at?: string;
}

const TICKER_KEY_RE = /^[A-Z0-9][A-Z0-9.-]{0,15}$/;
const MAX_TURN_SAVED_VERDICTS = 32;

function normalizeVerdictDecision(raw: unknown): "BUY" | "HOLD" | "SELL" | null {
  const token = String(raw ?? "").trim().toUpperCase();
  if (token === "BUY" || token === "STRONG_BUY") return "BUY";
  if (token === "HOLD" || token === "WATCH") return "HOLD";
  if (token === "SELL" || token === "REDUCE" || token === "AVOID" || token === "STRONG_SELL") {
    return "SELL";
  }
  return null;
}

export function extractAgentTurnSavedStockVerdicts(
  domain: FinancialDomain | Record<string, unknown> | null | undefined,
  localDecisions?: Readonly<Record<string, SavedAnalysisDecision>> | null,
): Record<string, AgentTurnSavedStockVerdict> {
  const merged = new Map<string, { decision: "BUY" | "HOLD" | "SELL"; summary: string; updatedAt: string; epoch: number }>();

  const recordCandidate = (rawTicker: unknown, rawDecision: unknown, rawSummary: unknown, rawTs: unknown) => {
    const ticker = String(rawTicker ?? "").trim().toUpperCase();
    if (!ticker || !TICKER_KEY_RE.test(ticker)) return;
    const decision = normalizeVerdictDecision(rawDecision);
    if (!decision) return;
    const updatedAt = typeof rawTs === "string" ? rawTs.trim().slice(0, 40) : "";
    const parsedEpoch = updatedAt ? Date.parse(updatedAt) : NaN;
    const epoch = Number.isFinite(parsedEpoch) ? parsedEpoch : 0;
    const summary = typeof rawSummary === "string" ? rawSummary.replace(/\s+/g, " ").trim().slice(0, 200) : "";
    const existing = merged.get(ticker);
    if (!existing || epoch >= existing.epoch) {
      merged.set(ticker, { decision, summary: summary || existing?.summary || "", updatedAt, epoch });
    }
  };

  if (domain && typeof domain === "object" && !Array.isArray(domain)) {
    const history = (domain as Record<string, unknown>).analysis_history;
    if (history && typeof history === "object" && !Array.isArray(history)) {
      for (const [tickerKey, rawEntries] of Object.entries(history as Record<string, unknown>)) {
        if (!Array.isArray(rawEntries)) continue;
        for (const entry of rawEntries) {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
          const rec = entry as Record<string, unknown>;
          recordCandidate(
            rec.ticker ?? tickerKey,
            rec.decision,
            rec.final_statement ?? rec.summary,
            rec.timestamp,
          );
        }
      }
    }
  }

  if (localDecisions && typeof localDecisions === "object") {
    for (const [tickerKey, entry] of Object.entries(localDecisions)) {
      if (!entry || typeof entry !== "object") continue;
      recordCandidate(tickerKey, entry.decision, entry.summary, entry.timestamp);
    }
  }

  const ordered = Array.from(merged.entries())
    .sort((a, b) => b[1].epoch - a[1].epoch || a[0].localeCompare(b[0]))
    .slice(0, MAX_TURN_SAVED_VERDICTS);

  const out: Record<string, AgentTurnSavedStockVerdict> = {};
  for (const [ticker, item] of ordered) {
    out[ticker] = {
      decision: item.decision,
      ...(item.summary ? { summary: item.summary } : {}),
      ...(item.updatedAt ? { updated_at: item.updatedAt } : {}),
    };
  }
  return out;
}

function readRiskProfileText(domain: Record<string, unknown> | null | undefined): string {
  if (!domain || typeof domain !== "object" || Array.isArray(domain)) return "";
  const profile =
    domain.profile && typeof domain.profile === "object" && !Array.isArray(domain.profile)
      ? (domain.profile as Record<string, unknown>)
      : null;
  const profilePreferences =
    profile?.preferences &&
    typeof profile.preferences === "object" &&
    !Array.isArray(profile.preferences)
      ? (profile.preferences as Record<string, unknown>)
      : null;
  const preferences =
    domain.preferences && typeof domain.preferences === "object" && !Array.isArray(domain.preferences)
      ? (domain.preferences as Record<string, unknown>)
      : null;
  const candidate =
    profilePreferences?.risk_profile ??
    profilePreferences?.risk_tolerance ??
    profile?.risk_profile ??
    profile?.risk_tolerance ??
    preferences?.risk_profile ??
    preferences?.risk_tolerance ??
    domain.risk_profile ??
    domain.risk_tolerance;
  return typeof candidate === "string" ? candidate.trim().toLowerCase() : "";
}

/**
 * Derive the effective investor persona using the exact same precedence as
 * Finance `advisor-recommendations.tsx` and `prepare-stock-debate.ts`:
 * explicit stated persona answers (`getInvestingPersona`) and saved risk_profile
 * win; otherwise adapt from the active portfolio risk bucket.
 */
export function deriveAgentTurnInvestorPersona(
  domain: FinancialDomain | Record<string, unknown> | null | undefined,
  fallbackPortfolio?: Record<string, unknown> | null,
): AgentTurnInvestorPersona | null {
  const domainRec =
    domain && typeof domain === "object" && !Array.isArray(domain)
      ? (domain as Record<string, unknown>)
      : null;
  if (domainRec) {
    const selectedProfile = selectProfileFromFinancialDomain(domainRec);
    if (selectedProfile?.preferences) {
      const stated = getInvestingPersona(selectedProfile.preferences);
      if (stated.kind === "careful") return "conservative";
      if (stated.kind === "growth") return "aggressive";
      if (stated.kind === "balanced") return "balanced";
      if (stated.kind === "mixed") return "mixed";
    }
  }
  const saved = readRiskProfileText(domainRec);
  if (saved.includes("conserv") || saved.includes("careful")) {
    return "conservative";
  }
  if (saved.includes("aggress") || saved.includes("growth")) {
    return "aggressive";
  }
  if (saved.includes("mix")) {
    return "mixed";
  }
  const primarySnap = domainRec ? summarizePortfolioSnapshot(domainRec) : null;
  const snap =
    primarySnap && primarySnap.holdings.length > 0
      ? primarySnap
      : fallbackPortfolio
        ? summarizePortfolioSnapshot(fallbackPortfolio)
        : null;
  if (snap && snap.holdings.length > 0) {
    const bucket = derivePortfolioRiskBucket(
      snap.holdings.map((row) => ({
        symbol: row.symbol,
        name: row.name,
        market_value: row.market_value,
        is_cash_equivalent: row.is_cash,
      })),
      snap.cash_value,
    );
    if (bucket === "aggressive") return "aggressive";
    if (bucket === "conservative") return "conservative";
    if (bucket === "moderate") return "balanced";
  }
  if (saved.includes("balanc") || saved.includes("moder")) {
    return "balanced";
  }
  return null;
}

export async function loadAgentTurnFinancialProjection(
  owner: { userId: string; vaultKey: string; vaultOwnerToken: string },
  isCurrent: () => boolean,
): Promise<{
  nwsReport: ReturnType<typeof readFinancialNws>;
  plaidPosture: string;
  investorPersona?: AgentTurnInvestorPersona | null;
  savedStockVerdicts?: Record<string, AgentTurnSavedStockVerdict>;
}> {
  if (!isCurrent()) {
    return { nwsReport: null, plaidPosture: "", investorPersona: null, savedStockVerdicts: {} };
  }
  const localDecisionsPromise =
    typeof KaiHistoryService?.getLocalLatestDecisions === "function"
      ? KaiHistoryService.getLocalLatestDecisions({
          userId: owner.userId,
          vaultKey: owner.vaultKey,
        }).catch(() => ({}))
      : Promise.resolve({});
  const cachedPortfolio = CacheService.getInstance().get<Record<string, unknown>>(
    CACHE_KEYS.PORTFOLIO_DATA(owner.userId),
  );
  if (PersonalKnowledgeModelService.isDomainAbsentInCachedMetadata?.(owner.userId, "financial")) {
    const localDecisions = await localDecisionsPromise;
    return {
      nwsReport: null,
      plaidPosture: "",
      investorPersona: deriveAgentTurnInvestorPersona(null, cachedPortfolio),
      savedStockVerdicts: extractAgentTurnSavedStockVerdicts(null, localDecisions),
    };
  }
  try {
    const [snapshot, localDecisions] = await Promise.all([
      PkmDomainResourceService.getStaleFirst({
        userId: owner.userId,
        vaultKey: owner.vaultKey,
        vaultOwnerToken: owner.vaultOwnerToken,
        domain: "financial",
        backgroundRefresh: true,
      }),
      localDecisionsPromise,
    ]);
    if (!isCurrent() || snapshot?.key.userId !== owner.userId || !snapshot.data) {
      return {
        nwsReport: null,
        plaidPosture: "",
        investorPersona: deriveAgentTurnInvestorPersona(null, cachedPortfolio),
        savedStockVerdicts: extractAgentTurnSavedStockVerdicts(null, localDecisions),
      };
    }
    const domain = snapshot.data as FinancialDomain;
    return {
      nwsReport: readFinancialNws(domain),
      plaidPosture: buildAgentTurnPlaidPosture(domain),
      investorPersona: deriveAgentTurnInvestorPersona(domain, cachedPortfolio),
      savedStockVerdicts: extractAgentTurnSavedStockVerdicts(domain, localDecisions),
    };
  } catch {
    const localDecisions = await localDecisionsPromise;
    return {
      nwsReport: null,
      plaidPosture: "",
      investorPersona: deriveAgentTurnInvestorPersona(null, cachedPortfolio),
      savedStockVerdicts: extractAgentTurnSavedStockVerdicts(null, localDecisions),
    };
  }
}

export async function loadAgentTurnNws(
  owner: { userId: string; vaultKey: string; vaultOwnerToken: string },
  isCurrent: () => boolean,
) {
  const { nwsReport } = await loadAgentTurnFinancialProjection(owner, isCurrent);
  return nwsReport;
}
