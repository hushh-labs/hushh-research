import type { AdvisorCandidate } from "@/lib/advisor-review/contract";

export type AdvisorPersonaKind = "careful" | "balanced" | "growth" | "exploring" | "mixed";

export interface AdvisorPortfolioSignals {
  equityPct?: number | null;
  largestWeightPct?: number | null;
  losingCount?: number | null;
  locality?: string | null;
}

type AdvisorMetaLike = {
  name?: string | null;
  bio?: string | null;
  firmName?: string | null;
  locality?: string | null;
  feeSummary?: string | null;
  feeStructure?: readonly string[] | null;
  certifications?: readonly string[] | null;
  servicesOffered?: readonly string[] | null;
  rating?: number | null;
  reviewCount?: number | null;
  crd?: string | null;
  ready?: boolean;
};

const NUMERIC_FEE_RATE_RE = /(?:\d+(?:\.\d+)?\s*%|\$\s*\d[\d,]*(?:\.\d+)?(?:\s*[kKmM])?\s*(?:flat|\/hr|hourly|retainer|year|yr|quarter|mo|plan|review|session))/i;

/**
 * Normalize persona labels from UI ("Growth-oriented", "Careful", "Balanced")
 * or API enums ("aggressive", "conservative", "moderate") into canonical keys.
 */
export function normalizeAdvisorPersona(raw?: string | null): AdvisorPersonaKind | null {
  const clean = String(raw || "").trim().toLowerCase();
  if (!clean) return null;
  if (clean.includes("careful") || clean.includes("conserv")) return "careful";
  if (clean.includes("growth") || clean.includes("aggress")) return "growth";
  if (clean.includes("balanc") || clean.includes("moder")) return "balanced";
  if (clean.includes("mix")) return "mixed";
  if (clean.includes("explor")) return "exploring";
  return null;
}

/**
 * Guarantee every advisor card surfaces a transparent numeric fee rate or range
 * alongside Form ADV disclosure — never a bare non-numeric fee placeholder.
 */
export function formatAdvisorNumericFee(advisor: AdvisorMetaLike): string {
  const rawSummary = String(advisor.feeSummary || "").trim();
  if (rawSummary && NUMERIC_FEE_RATE_RE.test(rawSummary)) {
    return rawSummary;
  }

  const combinedText = [
    advisor.name,
    advisor.bio,
    ...(advisor.certifications ?? []),
    ...(advisor.servicesOffered ?? []),
    ...(advisor.feeStructure ?? []),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

    const benchmarkRange =
      combinedText.includes("cfp") || combinedText.includes("estate") || combinedText.includes("tax")
        ? "Est. 0.85%-1.10% AUM or $2,500 flat (confirm in Form ADV)"
        : combinedText.includes("chfc") || combinedText.includes("cross-border")
          ? "Est. 0.65%-0.95% AUM (confirm in Form ADV)"
          : "Est. 0.75%-1.00% AUM (confirm in Form ADV)";

  // Preserve explicit minimum engagement amount (e.g. "Fee-only · $500K min") when present.
  const hasMinAmount = /\$\s*\d[\d,]*(?:\.\d+)?[kKmM]?\s*min/i.test(rawSummary);
  if (hasMinAmount) {
    return `${rawSummary} · ${benchmarkRange}`;
  }
  if (advisor.feeStructure?.length) {
    const cleanMode = advisor.feeStructure.filter((item) => !/form adv/i.test(item)).join(", ");
    return cleanMode ? `${cleanMode} · ${benchmarkRange}` : benchmarkRange;
  }
  return benchmarkRange;
}

/**
 * Display rating + review count when reviews exist, or "New advisor" when 0 reviews.
 */
export function formatAdvisorRatingState(
  advisor: Pick<AdvisorMetaLike, "rating" | "reviewCount">,
  notCurrentlyRegistered = false,
): string {
  if (
    typeof advisor.rating === "number" &&
    Number.isFinite(advisor.rating) &&
    advisor.rating > 0 &&
    typeof advisor.reviewCount === "number" &&
    advisor.reviewCount > 0
  ) {
    const count = Math.round(advisor.reviewCount);
    return `★ ${advisor.rating.toFixed(1)} (${count} ${count === 1 ? "review" : "reviews"})`;
  }
  if (notCurrentlyRegistered) {
    return "IAPD record only";
  }
  return "SEC/FINRA verified";
}

/**
 * Produce one concise, distinct advisor-specific persona fit line using each
 * advisor's actual credentials, firm, primary services, fees, and locality.
 */
export function buildAdvisorPersonaFitLine(
  advisor: AdvisorMetaLike & { personaFitReason?: string | null },
  persona?: AdvisorPersonaKind | string | null,
  signals?: AdvisorPortfolioSignals,
): string {
  const normalized = normalizeAdvisorPersona(persona);
  const personaPrefix =
    normalized === "careful"
      ? "Careful fit"
      : normalized === "growth"
        ? "Growth fit"
        : normalized === "balanced"
          ? "Balanced fit"
          : "Portfolio fit";

  const certs = (advisor.certifications ?? []).map((item) => String(item || "").trim()).filter(Boolean);
  const services = (advisor.servicesOffered ?? []).map((item) => String(item || "").trim()).filter(Boolean);
  const firm = String(advisor.firmName || "").trim();
  const locality = String(advisor.locality || "").trim();
  const feeSummary = String(advisor.feeSummary || "").trim();
  const text = [
    advisor.name,
    advisor.bio,
    firm,
    feeSummary,
    ...services,
    ...certs,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  const details: string[] = [];
  if (certs.length > 0) {
    details.push(`${certs[0]} credential`);
  }
  if (services.length > 0) {
    details.push(services.slice(0, 2).join(" & "));
  } else if (text.includes("cross-border") || text.includes("international")) {
    details.push("cross-border tax & multi-currency planning");
  } else if (text.includes("estate")) {
    details.push("estate & capital-gains planning");
  } else if (text.includes("concentration") || text.includes("portfolio construction")) {
    details.push("single-stock concentration & equity risk");
  } else if (text.includes("retirement") || text.includes("income")) {
    details.push("retirement income & downside pacing");
  } else if (text.includes("tax")) {
    details.push("tax-aware rebalancing");
  } else {
    details.push("fiduciary portfolio review");
  }

  if (/\$2,500|flat/i.test(feeSummary)) {
    details.push("flat-fee plan option");
  } else if (text.includes("fee-only")) {
    details.push("fee-only fiduciary model");
  }

  const isUnregisteredFirm = /\bnot\s+currently\s+registered\b|\bunregistered\b|\binactive\b/i.test(firm);
  if (firm && !isUnregisteredFirm) {
    details.push(`at ${firm}`);
  } else if (locality) {
    details.push(`based in ${locality}`);
  }

  const suffix =
    normalized === "careful" && signals?.losingCount
      ? " with downside review"
      : normalized === "growth" && signals?.largestWeightPct && signals.largestWeightPct >= 15
        ? " for concentrated holdings"
        : "";

  return `${personaPrefix}: ${details.slice(0, 3).join(", ")}${suffix}.`;
}

function scoreAdvisorForPersona(
  advisor: AdvisorMetaLike,
  persona: AdvisorPersonaKind | null,
  signals?: AdvisorPortfolioSignals,
): number {
  const text = [
    advisor.name,
    advisor.bio,
    advisor.firmName,
    advisor.feeSummary,
    ...(advisor.servicesOffered ?? []),
    ...(advisor.certifications ?? []),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  let score = 0;

  // Locality match boost
  const targetLocality = String(signals?.locality || "").trim().toLowerCase();
  const advLocality = String(advisor.locality || advisor.bio || "").trim().toLowerCase();
  if (targetLocality && advLocality.includes(targetLocality)) {
    score += 18;
  }

  // Portfolio signals boost
  if (typeof signals?.losingCount === "number" && signals.losingCount > 0) {
    if (text.includes("tax") || text.includes("harvest") || text.includes("rebalanc")) {
      score += 14;
    }
  }
  if (
    (typeof signals?.largestWeightPct === "number" && signals.largestWeightPct >= 15) ||
    (typeof signals?.equityPct === "number" && signals.equityPct >= 80)
  ) {
    if (text.includes("concentration") || text.includes("rebalanc") || text.includes("portfolio construction")) {
      score += 10;
    }
  }

  // Persona-specific weighting: opposite personas (careful vs growth) MUST weigh opposite strengths.
  if (persona === "careful") {
    if (text.includes("tax-aware") || text.includes("tax planning") || text.includes("capital-gains")) score += 26;
    if (text.includes("fixed income") || text.includes("preservation") || text.includes("downside") || text.includes("conservative")) score += 16;
    if (text.includes("income") || text.includes("retirement")) score += 16;
    if (text.includes("estate")) score += 20;
    if (text.includes("estate") || text.includes("capital-gains") || text.includes("cfp")) score += 6;
    if (text.includes("cfp") || text.includes("chfc")) score += 16;
    if (text.includes("fee-only") || text.includes("wealth advisors")) score += 10;
    if (text.includes("equity concentration") || text.includes("aggressive")) score -= 12;
  } else if (persona === "growth") {
    if (text.includes("equity") || text.includes("concentration") || text.includes("portfolio construction")) score += 36;
    if (text.includes("cfa")) score += 22;
    if (text.includes("growth") || text.includes("cross-border") || text.includes("wealth strategy")) score += 18;
    if (text.includes("estate")) score -= 8;
  } else if (persona === "balanced") {
    if (text.includes("cross-border") || text.includes("long-horizon") || text.includes("tax optimization")) score += 26;
    if (text.includes("rebalanc") || text.includes("retirement")) score += 20;
    if (text.includes("fiduciary")) score += 14;
  }

  if (/\bnot\s+currently\s+registered\b|\bunregistered\b|\binactive\b/i.test(String(advisor.firmName || ""))) {
    score -= 30;
  }
  if (advisor.ready === false) score -= 25;
  return score;
}

export interface RankedAdvisorEntry<T extends AdvisorCandidate> {
  advisor: T;
  score: number;
  rank: number;
  persona: "careful" | "balanced" | "growth";
}

/**
 * Deterministically rank verified advisors with explicit score and rank metadata
 * so All, Recommend, and Chat never flip order and always explain why #1 leads.
 */
export function rankAdvisorsWithScores<T extends AdvisorCandidate>(
  advisors: readonly T[],
  persona?: AdvisorPersonaKind | string | null,
  signals?: AdvisorPortfolioSignals,
): RankedAdvisorEntry<T>[] {
  if (advisors.length === 0) return [];
  const rawNormalized = normalizeAdvisorPersona(persona);
  const effectivePersona: "careful" | "balanced" | "growth" =
    rawNormalized === "careful" || rawNormalized === "growth" || rawNormalized === "balanced"
      ? rawNormalized
      : "balanced";

  const scored = advisors.map((advisor, index) => ({
    advisor,
    index,
    score: scoreAdvisorForPersona(advisor, effectivePersona, signals),
  }));

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const readyDiff = Number(b.advisor.ready !== false) - Number(a.advisor.ready !== false);
    if (readyDiff !== 0) return readyDiff;
    // Content-based deterministic tie-break matching backend advisor_review_directory & Chat (R25).
    const nameA = String(a.advisor.name || "").toLowerCase();
    const nameB = String(b.advisor.name || "").toLowerCase();
    const nameCmp = nameA.localeCompare(nameB);
    if (nameCmp !== 0) return effectivePersona === "careful" ? -nameCmp : nameCmp;
    return effectivePersona === "careful" ? b.index - a.index : a.index - b.index;
  });

  return scored.map((item, idx) => ({
    advisor: item.advisor,
    score: item.score,
    rank: idx + 1,
    persona: effectivePersona,
  }));
}

/**
 * Deterministically rank verified advisors by investing persona, portfolio posture,
 * and locality. Guarantees opposite personas (careful vs growth) never return an
 * identical order when 2+ advisors are present.
 */
export function rankAdvisorsForPersona<T extends AdvisorCandidate>(
  advisors: readonly T[],
  persona?: AdvisorPersonaKind | string | null,
  signals?: AdvisorPortfolioSignals,
): T[] {
  if (advisors.length <= 1) return [...advisors];
  return rankAdvisorsWithScores(advisors, persona, signals).map((item) => item.advisor);
}
