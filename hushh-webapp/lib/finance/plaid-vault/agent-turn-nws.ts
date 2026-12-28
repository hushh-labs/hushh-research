import { PkmDomainResourceService } from "@/lib/pkm/pkm-domain-resource";
import { CacheService, CACHE_KEYS } from "@/lib/services/cache-service";
import { selectProfileFromFinancialDomain } from "@/lib/services/finance-profile-service";
import { PersonalKnowledgeModelService } from "@/lib/services/personal-knowledge-model-service";
import { getInvestingPersona } from "@/lib/finance/investing-persona";
import { derivePortfolioRiskBucket } from "@/lib/finance/portfolio-risk";
import { summarizePortfolioSnapshot } from "@/lib/finance/portfolio-snapshot-summary";
import { readFinancialNws } from "./nws-financial-report";
import { buildAgentTurnPlaidPosture } from "./plaid-chat-client-tools";
import type { FinancialDomain } from "./types";

export type AgentTurnInvestorPersona = "aggressive" | "balanced" | "conservative" | "mixed";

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
}> {
  if (!isCurrent()) return { nwsReport: null, plaidPosture: "", investorPersona: null };
  const cachedPortfolio = CacheService.getInstance().get<Record<string, unknown>>(
    CACHE_KEYS.PORTFOLIO_DATA(owner.userId),
  );
  if (PersonalKnowledgeModelService.isDomainAbsentInCachedMetadata?.(owner.userId, "financial")) {
    return {
      nwsReport: null,
      plaidPosture: "",
      investorPersona: deriveAgentTurnInvestorPersona(null, cachedPortfolio),
    };
  }
  try {
    const snapshot = await PkmDomainResourceService.getStaleFirst({
      userId: owner.userId,
      vaultKey: owner.vaultKey,
      vaultOwnerToken: owner.vaultOwnerToken,
      domain: "financial",
      backgroundRefresh: true,
    });
    if (!isCurrent() || snapshot?.key.userId !== owner.userId || !snapshot.data) {
      return {
        nwsReport: null,
        plaidPosture: "",
        investorPersona: deriveAgentTurnInvestorPersona(null, cachedPortfolio),
      };
    }
    const domain = snapshot.data as FinancialDomain;
    return {
      nwsReport: readFinancialNws(domain),
      plaidPosture: buildAgentTurnPlaidPosture(domain),
      investorPersona: deriveAgentTurnInvestorPersona(domain, cachedPortfolio),
    };
  } catch {
    return {
      nwsReport: null,
      plaidPosture: "",
      investorPersona: deriveAgentTurnInvestorPersona(null, cachedPortfolio),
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
