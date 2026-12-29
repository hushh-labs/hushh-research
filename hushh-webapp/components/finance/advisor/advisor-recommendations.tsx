"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { KaiControlSurface } from "@/components/app-ui/finance-control-surface";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import { Input } from "@/components/ui/input";
import { MorphyCombobox } from "@hushh/morphy/ui/searchable-combobox";
import { BarChart3, Landmark, FileText, Map as MapPinIcon, ScrollText } from "@/components/icons";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { KaiProfileService } from "@/lib/services/finance-profile-service";
import { CacheService, CACHE_KEYS } from "@/lib/services/cache-service";
import { getFinancialCompatibilityView } from "@/lib/finance/brokerage/financial-sources";
import { getInvestingPersona } from "@/lib/finance/investing-persona";
import { derivePortfolioRiskBucket, type RiskClassifiableHolding } from "@/lib/finance/portfolio-risk";
import {
  isSampleOrDemoPortfolio,
  marketFromHoldings,
  readRememberedPortfolioMarketRegion,
  readSelectedMarketRegion,
} from "@/lib/finance/market-region";
import { requireFinanceSession, type FinanceShareContext } from "@/lib/services/finance-sharing-service";
import { advisorRequest } from "@/lib/advisor-review/service";
import type { AdvisorCandidate } from "@/lib/advisor-review/contract";
import {
  ADVISOR_SERVICES,
  advisorServiceLabel,
  matchAdvisorServices,
  normalizeAdvisorService,
  type AdvisorService,
} from "@/lib/advisor-review/matching";
import finance from "@/components/finance/shared/finance-workspace.module.css";
import styles from "./advisor-review.module.css";

const serviceIcons = [BarChart3, Landmark, FileText, ScrollText];

export const ADVISOR_LOCATION_COUNTRIES = [
  { code: "US", label: "United States", postalLabel: "ZIP code", placeholder: "ZIP code (e.g. 98033)" },
  { code: "IN", label: "India", postalLabel: "PIN code", placeholder: "PIN code (e.g. 560001)" },
  { code: "GB", label: "United Kingdom", postalLabel: "Postcode", placeholder: "Postcode (e.g. SW1A 1AA)" },
  { code: "CA", label: "Canada", postalLabel: "Postal code", placeholder: "Postal code (e.g. M5V 3L9)" },
  { code: "SG", label: "Singapore", postalLabel: "Postal code", placeholder: "Postal code" },
  { code: "AE", label: "United Arab Emirates", postalLabel: "Area code", placeholder: "Area or postal code" },
  { code: "GLOBAL", label: "Remote / Any country", postalLabel: "Postal code", placeholder: "ZIP or postal code (optional)" },
] as const;

export type AdvisorCountryCode = (typeof ADVISOR_LOCATION_COUNTRIES)[number]["code"];

export const ADVISOR_LOCATION_COUNTRY_OPTIONS = ADVISOR_LOCATION_COUNTRIES.map((option) => ({
  value: option.code,
  label: option.label,
}));

export type AppliedAdvisorLocation =
  | { kind: "postal"; country: AdvisorCountryCode; postalCode: string; radiusMiles: number }
  | { kind: "coords"; country: AdvisorCountryCode; latitude: number; longitude: number; radiusMiles: number };

export type EnrichedAdvisorMatch = {
  advisor: AdvisorCandidate;
  reason: string;
  inNetwork: boolean;
  isNearby: boolean;
};

export function detectDefaultCountry(userId?: string): AdvisorCountryCode {
  if (userId) {
    // 1. Respect an explicit market region chosen by the user first.
    const selectedRegion = readSelectedMarketRegion(userId);
    if (selectedRegion === "US" || selectedRegion === "IN") {
      return selectedRegion;
    }
  }
  // 2. Check the user's device timezone next so an India user is never flipped to US
  // just because they tried a USD sample portfolio.
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
    if (tz === "Asia/Kolkata" || tz === "Asia/Calcutta") return "IN";
    if (tz === "Europe/London") return "GB";
    if (tz === "America/Toronto" || tz === "America/Vancouver" || tz === "America/Halifax") return "CA";
    if (tz === "Asia/Singapore") return "SG";
    if (tz === "Asia/Dubai") return "AE";
    if (tz.startsWith("America/")) return "US";
  } catch {
    // Fall through to non-demo portfolio check.
  }
  if (userId) {
    const rememberedRegion = readRememberedPortfolioMarketRegion(userId);
    if (rememberedRegion === "US" || rememberedRegion === "IN") {
      return rememberedRegion;
    }
    const cache = CacheService.getInstance();
    const cached =
      cache.get<Record<string, unknown>>(CACHE_KEYS.PORTFOLIO_DATA(userId)) ??
      cache.get<Record<string, unknown>>(CACHE_KEYS.DOMAIN_DATA(userId, "financial"));
    const portfolioObj =
      cached && typeof cached === "object" && cached.portfolio && typeof cached.portfolio === "object"
        ? (cached.portfolio as Record<string, unknown>)
        : cached;
    if (!isSampleOrDemoPortfolio(portfolioObj as Record<string, unknown> | null | undefined)) {
      const holdings = (portfolioObj && Array.isArray(portfolioObj.holdings) ? portfolioObj.holdings : []) as Array<{
        symbol?: string | null;
        currency?: string | null;
        iso_currency_code?: string | null;
      }>;
      const inferredRegion = marketFromHoldings(holdings);
      if (inferredRegion === "US" || inferredRegion === "IN") {
        return inferredRegion;
      }
    }
  }
  return "US";
}

function isValidCandidateShape(person: unknown): person is AdvisorCandidate {
  if (!person || typeof person !== "object") return false;
  const candidate = person as Record<string, unknown>;
  if (
    typeof candidate.userId !== "string" ||
    typeof candidate.name !== "string" ||
    typeof candidate.personRef !== "string" ||
    !/^[0-9a-f-]{36}$/i.test(candidate.personRef)
  ) {
    return false;
  }
  if (
    candidate.servicesOffered !== undefined &&
    (!Array.isArray(candidate.servicesOffered) ||
      candidate.servicesOffered.some((value) => typeof value !== "string"))
  ) {
    return false;
  }
  return candidate.verified === true;
}

function matchesSearchFilter(person: AdvisorCandidate, rawQuery: string): boolean {
  const needle = rawQuery.trim().toLowerCase();
  if (!needle) return true;
  const haystack = [
    person.name,
    person.bio,
    person.crd ?? "",
    person.locality ?? "",
    person.feeSummary ?? "",
    ...(person.servicesOffered ?? []),
  ]
    .join(" ")
    .toLowerCase();
  return haystack.includes(needle);
}

export type PooledCandidate = {
  advisor: AdvisorCandidate;
  inNetwork: boolean;
  isNearby: boolean;
};

function candidateQualityScore(entry: PooledCandidate): number {
  return (
    (entry.inNetwork ? 8 : 0) +
    (entry.isNearby ? 4 : 0) +
    (entry.advisor.ready ? 2 : 0) +
    ((entry.advisor.bio?.trim().length ?? 0) > 0 ? 1 : 0)
  );
}

function mergeServicesOffered(a?: string[], b?: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [...(a ?? []), ...(b ?? [])]) {
    const trimmed = String(raw || "").trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function dedupeAdvisorPool(
  candidates: AdvisorCandidate[],
  networkRefs: ReadonlySet<string>,
  nearbyRefs: ReadonlySet<string>,
): PooledCandidate[] {
  const byIdentity = new Map<string, PooledCandidate>();
  for (const person of candidates) {
    const crdKey = String(person.crd || "").trim().toLowerCase();
    const nameKey = String(person.name || "").trim().toLowerCase().replace(/\s+/g, " ");
    const identityKey = crdKey
      ? nameKey
        ? `crd:${crdKey}::${nameKey}`
        : `crd:${crdKey}`
      : `ref:${person.personRef.toLowerCase()}`;
    const nextEntry: PooledCandidate = {
      advisor: person,
      inNetwork: networkRefs.has(person.personRef),
      isNearby: nearbyRefs.has(person.personRef),
    };
    const existing = byIdentity.get(identityKey);
    if (!existing) {
      byIdentity.set(identityKey, nextEntry);
      continue;
    }
    const preferNext = candidateQualityScore(nextEntry) > candidateQualityScore(existing);
    const chosen = preferNext ? nextEntry.advisor : existing.advisor;
    const other = preferNext ? existing.advisor : nextEntry.advisor;
    const mergedServices = mergeServicesOffered(chosen.servicesOffered, other.servicesOffered);
    byIdentity.set(identityKey, {
      advisor: {
        ...chosen,
        bio: chosen.bio?.trim() ? chosen.bio : other.bio,
        servicesOffered: mergedServices,
      },
      inNetwork: existing.inNetwork || nextEntry.inNetwork,
      isNearby: existing.isNearby || nextEntry.isNearby,
    });
  }
  return [...byIdentity.values()];
}

export type InvestorContextSignals = {
  personaRisk: "aggressive" | "balanced" | "conservative" | "mixed";
  portfolioRisk: "aggressive" | "moderate" | "conservative" | "unknown";
  hasLosers: boolean;
  isConcentrated: boolean;
  totalValue: number;
};

function readCachedPortfolioSignals(userId: string): Omit<InvestorContextSignals, "personaRisk"> {
  const cache = CacheService.getInstance();
  const cached =
    cache.get<Record<string, unknown>>(CACHE_KEYS.PORTFOLIO_DATA(userId)) ??
    cache.get<Record<string, unknown>>(CACHE_KEYS.DOMAIN_DATA(userId, "financial"));
  const isDomainEnvelope = Boolean(
    cached &&
      typeof cached === "object" &&
      ("sources" in cached ||
        "financial_core_v7" in cached ||
        "connections_v1" in cached ||
        "documents" in cached),
  );
  const compatPortfolio =
    cached && isDomainEnvelope
      ? (() => {
          const compat = getFinancialCompatibilityView(cached);
          return compat.activePortfolio ?? compat.statementPortfolio ?? compat.plaidPortfolio;
        })()
      : null;
  const portfolioObj =
    compatPortfolio && typeof compatPortfolio === "object"
      ? (compatPortfolio as unknown as Record<string, unknown>)
      : cached && typeof cached === "object" && cached.portfolio && typeof cached.portfolio === "object"
        ? (cached.portfolio as Record<string, unknown>)
        : cached;
  const holdings = (portfolioObj && Array.isArray(portfolioObj.holdings) ? portfolioObj.holdings : []) as Array<
    Record<string, unknown>
  >;
  const cashBalance =
    typeof portfolioObj?.cash_balance === "number" && Number.isFinite(portfolioObj.cash_balance)
      ? portfolioObj.cash_balance
      : 0;
  const totalValue =
    holdings.reduce((sum, h) => sum + (typeof h.market_value === "number" ? h.market_value : 0), 0) + cashBalance;
  const maxVal = holdings.reduce(
    (max, h) => Math.max(max, typeof h.market_value === "number" ? h.market_value : 0),
    0,
  );
  const hasLosers = holdings.some(
    (h) =>
      (typeof h.unrealized_gain_loss_pct === "number" && h.unrealized_gain_loss_pct <= -5) ||
      (typeof h.unrealized_gain_loss === "number" && h.unrealized_gain_loss <= -500),
  );
  const isConcentrated = totalValue > 0 && maxVal / totalValue >= 0.15;
  const portfolioRisk = derivePortfolioRiskBucket(holdings as unknown as RiskClassifiableHolding[], cashBalance);
  return { portfolioRisk, hasLosers, isConcentrated, totalValue };
}

export function scoreAdvisorPersonalFit(
  entry: PooledCandidate,
  service: AdvisorService,
  signals: InvestorContextSignals,
  appliedLocation: AppliedAdvisorLocation | null,
): { score: number; fitReason: string } {
  const advisor = entry.advisor;
  const servicesLower = (advisor.servicesOffered ?? []).map((s) => s.toLowerCase());
  const text = `${advisor.name} ${advisor.bio || ""} ${advisor.locality || ""} ${advisor.feeSummary || ""} ${servicesLower.join(" ")}`.toLowerCase();
  const directServiceMatch = matchAdvisorServices([advisor], service, "").length > 0;

  let score = 0;
  const reasons: string[] = [];

  if (entry.inNetwork) {
    score += 18;
    reasons.push("In your network");
  }
  if (entry.isNearby) {
    score += 14;
    reasons.push("Nearby");
  } else if (appliedLocation && advisor.locality) {
    const loc = advisor.locality.toLowerCase();
    if (
      (appliedLocation.kind === "postal" && loc.includes(appliedLocation.postalCode.toLowerCase())) ||
      (appliedLocation.country === "US" && /\b(us|usa|wa|ca|ny|tx|il|ma|fl|seattle|san francisco|new york|austin|chicago)\b/.test(loc)) ||
      (appliedLocation.country === "IN" && /\b(in|india|bengaluru|bangalore|mumbai|delhi)\b/.test(loc))
    ) {
      score += 8;
      reasons.push(`Serves ${advisor.locality}`);
    }
  }

  // Genuine persona-driven differentiation: explicit Conservative or Aggressive
  // persona choices always take precedence (e.g. a user with an aggressive
  // portfolio choosing Conservative to de-risk). When persona is balanced, adapt
  // to the observed portfolio risk posture.
  const effectiveStyle: "aggressive" | "balanced" | "conservative" =
    signals.personaRisk === "conservative"
      ? "conservative"
      : signals.personaRisk === "aggressive"
        ? "aggressive"
        : signals.portfolioRisk === "aggressive"
          ? "aggressive"
          : signals.portfolioRisk === "conservative"
            ? "conservative"
            : "balanced";

  if (effectiveStyle === "aggressive") {
    const growthFit =
      /\b(growth|high-growth|equity|tech|concentrated|stock|active|capital appreciation|cfa|rsus|options|entrepreneur)\b/.test(text);
    const conservativeTilt =
      /\b(conservative|capital preservation|preservation|fixed income|income only|dividend income|annuit)\b/.test(text);
    if (growthFit && !conservativeTilt) {
      score += 24;
      reasons.push("Fits your growth-oriented persona");
    } else if (growthFit) {
      score += 12;
      reasons.push("Offers growth-capable equity guidance");
    } else if (conservativeTilt) {
      score -= 10;
    }
    if (servicesLower.some((s) => s.includes("tax"))) {
      score += 8;
    }
  } else if (effectiveStyle === "conservative") {
    const preservationFit =
      /\b(conservative|capital preservation|preservation|income|dividend|retirement|estate|chfc|fixed income|steady|wealth protection)\b/.test(text);
    const aggressiveOnly =
      /\b(high-growth|aggressive|options|venture|speculative|concentrated)\b/.test(text) && !preservationFit;
    if (preservationFit) {
      score += 24;
      reasons.push("Fits your Careful (capital-preservation) persona");
    } else if (aggressiveOnly) {
      score -= 10;
    }
    if (servicesLower.some((s) => s.includes("retirement") || s.includes("estate"))) {
      score += 10;
    }
  } else {
    const balancedFit =
      /\b(balanced|holistic|comprehensive|diversif|financial planning|cfp|retirement|tax)\b/.test(text);
    if (balancedFit) {
      score += 20;
      reasons.push(
        signals.personaRisk === "mixed"
          ? "Fits your mixed investing preferences"
          : "Fits your balanced investing persona",
      );
    }
    if (servicesLower.length >= 2) {
      score += 8;
    }
  }

  if (signals.hasLosers || signals.isConcentrated) {
    if (/\b(tax|rebalanc|concentrat|portfolio management|risk|cfa)\b/.test(text)) {
      score += 10;
      reasons.push(signals.hasLosers ? "Can review losing holdings & tax impact" : "Experienced with concentrated holdings");
    }
  }

  if (directServiceMatch) {
    score += 14;
    reasons.push(`Lists ${advisorServiceLabel(service)} among their services.`);
  }
  if (advisor.crd) score += 3;
  if (advisor.ready) score += 2;

  const uniqueReasons = [...new Set(reasons)];
  const fitReason =
    uniqueReasons.length > 0
      ? uniqueReasons.join(" · ")
      : advisor.bio?.trim() || "Verified financial advisor";
  return { score, fitReason };
}

export function useAdvisorRecommendations(context: FinanceShareContext, query: string) {
  const pathname = usePathname();
  const [enabled, setEnabled] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [service, setService] = useState<AdvisorService | null>(null);
  const [personaRisk, setPersonaRisk] = useState<"aggressive" | "balanced" | "conservative" | "mixed">("balanced");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [matches, setMatches] = useState<EnrichedAdvisorMatch[]>([]);
  const [fallbackMatches, setFallbackMatches] = useState<EnrichedAdvisorMatch[]>([]);
  const [country, setCountry] = useState<AdvisorCountryCode>(() =>
    detectDefaultCountry(context.userId),
  );
  const [postalInput, setPostalInput] = useState("");
  const [radiusMiles, setRadiusMiles] = useState(25);
  const [appliedLocation, setAppliedLocation] = useState<AppliedAdvisorLocation | null>(null);
  const [locating, setLocating] = useState(false);
  const [locationNote, setLocationNote] = useState<string | null>(null);
  const [networkCount, setNetworkCount] = useState(0);
  const [nearbyCount, setNearbyCount] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const sequence = useRef(0);
  const abort = useRef<AbortController | null>(null);
  const saving = useRef(false);
  const pending = useRef(false);
  const connectionsCacheRef = useRef<{ userId: string; items: AdvisorCandidate[]; expiresAt: number } | null>(null);
  const personaRiskRef = useRef(personaRisk);
  personaRiskRef.current = personaRisk;

  const countryMeta = useMemo(
    () =>
      ADVISOR_LOCATION_COUNTRIES.find((item) => item.code === country) ??
      ADVISOR_LOCATION_COUNTRIES[0],
    [country],
  );

  const clear = useCallback(() => {
    if (saving.current) return false;
    sequence.current++;
    abort.current?.abort();
    pending.current = false;
    setEnabled(false);
    setService(null);
    setChoosing(false);
    setMatches([]);
    setFallbackMatches([]);
    setNetworkCount(0);
    setNearbyCount(0);
    setLocationNote(null);
    setLocating(false);
    setError(null);
    setBusy(false);
    return true;
  }, []);

  const dismissChooser = useCallback(() => {
    if (saving.current) return false;
    if (service !== null) {
      setChoosing(false);
      setError(null);
      return true;
    }
    return clear();
  }, [clear, service]);

  useBackLayer(pathname, enabled ? 2 : 0, () => {
    clear();
    return true;
  });

  useEffect(
    () => () => {
      sequence.current++;
      abort.current?.abort();
    },
    [context],
  );

  const applyPostalLocation = useCallback(
    (nextCountry = country, rawPostal = postalInput, nextRadius = radiusMiles) => {
      const trimmed = rawPostal.trim();
      if (trimmed.length < 3) {
        setAppliedLocation(null);
        setLocationNote(null);
        return;
      }
      setAppliedLocation({
        kind: "postal",
        country: nextCountry,
        postalCode: trimmed,
        radiusMiles: nextRadius,
      });
      const label =
        ADVISOR_LOCATION_COUNTRIES.find((item) => item.code === nextCountry)?.label ??
        nextCountry;
      setLocationNote(
        nextCountry === "US"
          ? `Scanning within ${nextRadius} mi of ${trimmed}`
          : `Remote-ready advisors enabled for ${label} (${trimmed})`,
      );
    },
    [country, postalInput, radiusMiles],
  );

  const clearLocation = useCallback(() => {
    setPostalInput("");
    setAppliedLocation(null);
    setLocationNote(null);
    setNearbyCount(0);
  }, []);

  const useDeviceLocation = useCallback(() => {
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      setLocationNote("Device location is unavailable. Enter your ZIP or PIN code instead.");
      return;
    }
    setLocating(true);
    setLocationNote("Detecting your location…");
    navigator.geolocation.getCurrentPosition(
      (position) => {
        if (!context.isCurrent()) return;
        setLocating(false);
        const lat = position.coords.latitude;
        const lng = position.coords.longitude;
        const looksLikeIndia = lat >= 6 && lat <= 37.5 && lng >= 68 && lng <= 98;
        const inferredCountry: AdvisorCountryCode = looksLikeIndia ? "IN" : country;
        if (looksLikeIndia && country !== "IN") {
          setCountry("IN");
        }
        setAppliedLocation({
          kind: "coords",
          country: inferredCountry,
          latitude: lat,
          longitude: lng,
          radiusMiles,
        });
        setLocationNote(
          inferredCountry === "IN"
            ? "Location detected (India) · Including remote-ready verified advisors"
            : `Scanning nearby advisors within ${radiusMiles} mi of your location`,
        );
      },
      () => {
        if (!context.isCurrent()) return;
        setLocating(false);
        setLocationNote("Location permission is off. Enter your country and ZIP / PIN code instead.");
      },
      { enableHighAccuracy: false, timeout: 10000, maximumAge: 60000 },
    );
  }, [context, country, radiusMiles]);

  const start = async () => {
    if (pending.current || !context.isCurrent()) return;
    const ticket = ++sequence.current;
    pending.current = true;
    setEnabled(true);
    setBusy(true);
    setError(null);
    setMatches([]);
    setFallbackMatches([]);
    try {
      const profile = await KaiProfileService.getProfile(context);
      requireFinanceSession(context);
      if (ticket !== sequence.current) return;
      const stated = getInvestingPersona(profile.preferences);
      if (stated.kind === "mixed") {
        setPersonaRisk("mixed");
      } else if (stated.kind === "careful") {
        setPersonaRisk("conservative");
      } else if (stated.kind === "growth") {
        setPersonaRisk("aggressive");
      } else {
        const hasExplicitPersona =
          stated.kind !== "exploring" || Boolean(profile.preferences.risk_profile_selected_at);
        const rawRisk = hasExplicitPersona
          ? String(profile.preferences.risk_profile || "balanced").trim().toLowerCase()
          : "balanced";
        setPersonaRisk(
          rawRisk === "aggressive" || rawRisk === "conservative" ? rawRisk : "balanced",
        );
      }
      const selected = normalizeAdvisorService(profile.preferences.advisor_service);
      setService(selected);
      setChoosing(!selected);
    } catch {
      if (ticket === sequence.current && context.isCurrent()) {
        setError("Recommendations could not be loaded. Please try again.");
      }
    } finally {
      if (ticket === sequence.current && context.isCurrent()) {
        pending.current = false;
        setBusy(false);
      }
    }
  };

  const choose = async (selected: AdvisorService) => {
    if (pending.current || !context.isCurrent()) return;
    if (postalInput.trim().length >= 3 && !appliedLocation) {
      applyPostalLocation(country, postalInput, radiusMiles);
    }
    const ticket = ++sequence.current;
    saving.current = true;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      await KaiProfileService.savePreferences({
        ...context,
        mode: "edit",
        updates: { advisor_service: selected },
        beforeEffect: async () => requireFinanceSession(context),
      });
      requireFinanceSession(context);
      if (ticket !== sequence.current) return;
      setService(selected);
      setChoosing(false);
    } catch {
      if (ticket === sequence.current && context.isCurrent()) {
        if (service !== null) {
          setService(selected);
          setChoosing(false);
        } else {
          setError("Your choice could not be saved. Please try again.");
        }
      }
    } finally {
      saving.current = false;
      if (ticket === sequence.current && context.isCurrent()) {
        pending.current = false;
        setBusy(false);
      }
    }
  };

  useEffect(() => {
    if (!enabled || !service || choosing) return;
    const ticket = ++sequence.current;
    const controller = new AbortController();
    abort.current?.abort();
    abort.current = controller;
    setBusy(true);
    setError(null);
    setMatches([]);
    setFallbackMatches([]);

    void (async () => {
      try {
        requireFinanceSession(context);
        const shouldScanNearby =
          appliedLocation !== null &&
          (appliedLocation.kind === "coords"
            ? appliedLocation.country === "US"
            : appliedLocation.country === "US" && appliedLocation.postalCode.length >= 3);

        const cachedConnections =
          connectionsCacheRef.current &&
          connectionsCacheRef.current.userId === context.userId &&
          connectionsCacheRef.current.expiresAt > Date.now()
            ? connectionsCacheRef.current.items
            : null;

        const [recommendedResult, connectionsResult, globalResult, nearbyResult] =
          await Promise.all([
            advisorRequest<{ items: AdvisorCandidate[] }>(
              context,
              "/candidates",
              "POST",
              { scope: "recommended", service, ...(query ? { query } : {}) },
              controller.signal,
            ),
            cachedConnections
              ? Promise.resolve({ items: cachedConnections })
              : advisorRequest<{ items: AdvisorCandidate[] }>(
                  context,
                  "/candidates",
                  "POST",
                  { scope: "connections" },
                  controller.signal,
                )
                  .then((res) => {
                    if (Array.isArray(res.items)) {
                      connectionsCacheRef.current = {
                        userId: context.userId,
                        items: res.items,
                        expiresAt: Date.now() + 60_000,
                      };
                    }
                    return res;
                  })
                  .catch(() => ({ items: [] as AdvisorCandidate[] })),
            advisorRequest<{ items: AdvisorCandidate[] }>(
              context,
              "/candidates",
              "POST",
              { scope: "global", query: query || "", page: 1 },
              controller.signal,
            ).catch(() => ({ items: [] as AdvisorCandidate[] })),
            shouldScanNearby && appliedLocation
              ? advisorRequest<{ items: AdvisorCandidate[] }>(
                  context,
                  "/candidates",
                  "POST",
                  appliedLocation.kind === "coords"
                    ? {
                        scope: "nearby",
                        latitude: appliedLocation.latitude,
                        longitude: appliedLocation.longitude,
                        radiusMiles: appliedLocation.radiusMiles,
                        page: 1,
                      }
                    : {
                        scope: "nearby",
                        postalCode: appliedLocation.postalCode,
                        radiusMiles: appliedLocation.radiusMiles,
                        page: 1,
                      },
                  controller.signal,
                ).catch(() => ({ items: [] as AdvisorCandidate[] }))
              : Promise.resolve({ items: [] as AdvisorCandidate[] }),
          ]);

        requireFinanceSession(context);
        if (ticket !== sequence.current || controller.signal.aborted) return;

        if (
          !Array.isArray(recommendedResult.items) ||
          recommendedResult.items.length > 30 ||
          recommendedResult.items.some(
            (person) =>
              !person ||
              typeof person.userId !== "string" ||
              typeof person.name !== "string" ||
              typeof person.personRef !== "string" ||
              !/^[0-9a-f-]{36}$/i.test(person.personRef) ||
              !Array.isArray(person.servicesOffered) ||
              person.servicesOffered.some((value) => typeof value !== "string"),
          )
        ) {
          throw new Error("Invalid advisor response");
        }

        const validRecommended = recommendedResult.items.filter(
          (person) => isValidCandidateShape(person) && person.userId !== context.userId,
        );
        const validConnections = (Array.isArray(connectionsResult.items)
          ? connectionsResult.items
          : []
        ).filter((person) => isValidCandidateShape(person) && person.userId !== context.userId);
        const validNearby = (Array.isArray(nearbyResult.items)
          ? nearbyResult.items
          : []
        ).filter((person) => isValidCandidateShape(person) && person.userId !== context.userId);
        const validGlobal = (Array.isArray(globalResult.items)
          ? globalResult.items
          : []
        ).filter((person) => isValidCandidateShape(person) && person.userId !== context.userId);

        const rawNetworkRefs = new Set(validConnections.map((person) => person.personRef));
        const rawNearbyRefs = new Set(validNearby.map((person) => person.personRef));
        const unifiedPool = dedupeAdvisorPool(
          [...validConnections, ...validNearby, ...validRecommended, ...validGlobal],
          rawNetworkRefs,
          rawNearbyRefs,
        );
        setNetworkCount(unifiedPool.filter((entry) => entry.inNetwork).length);
        setNearbyCount(unifiedPool.filter((entry) => entry.isNearby).length);

        const queryFilteredPool = unifiedPool.filter((entry) =>
          matchesSearchFilter(entry.advisor, query),
        );
        const portfolioSignals = readCachedPortfolioSignals(context.userId);
        const investorSignals: InvestorContextSignals = {
          personaRisk: personaRiskRef.current,
          ...portfolioSignals,
        };

        const directServiceMatches = matchAdvisorServices(
          queryFilteredPool.map((entry) => entry.advisor),
          service,
          context.userId,
        );
        const directRefs = new Set(directServiceMatches.map((item) => item.advisor.personRef));
        const poolByRef = new Map(queryFilteredPool.map((entry) => [entry.advisor.personRef, entry]));

        const enrichedPrimary: EnrichedAdvisorMatch[] = directServiceMatches
          .map((item) => {
            const entry = poolByRef.get(item.advisor.personRef) ?? {
              advisor: item.advisor,
              inNetwork: false,
              isNearby: false,
            };
            const { score, fitReason } = scoreAdvisorPersonalFit(
              entry,
              service,
              investorSignals,
              appliedLocation,
            );
            const reasonParts = [
              entry.inNetwork ? "In your network" : null,
              entry.isNearby ? "Nearby match" : null,
              item.reason,
              fitReason
                .split(" · ")
                .filter(
                  (part) =>
                    part !== "In your network" &&
                    part !== "Nearby" &&
                    part !== item.reason,
                )[0] ?? null,
            ].filter(Boolean);
            return {
              advisor: item.advisor,
              reason: reasonParts.join(" · "),
              inNetwork: entry.inNetwork,
              isNearby: entry.isNearby,
              score,
            };
          })
          .sort((a, b) => b.score - a.score || a.advisor.name.localeCompare(b.advisor.name))
          .map(({ advisor, reason, inNetwork, isNearby }) => ({
            advisor,
            reason,
            inNetwork,
            isNearby,
          }));

        const secondary: EnrichedAdvisorMatch[] = queryFilteredPool
          .filter((entry) => !directRefs.has(entry.advisor.personRef))
          .map((entry) => {
            const { score, fitReason } = scoreAdvisorPersonalFit(
              entry,
              service,
              investorSignals,
              appliedLocation,
            );
            return {
              advisor: entry.advisor,
              reason: fitReason,
              inNetwork: entry.inNetwork,
              isNearby: entry.isNearby,
              score,
            };
          })
          .sort((a, b) => b.score - a.score || a.advisor.name.localeCompare(b.advisor.name))
          .map(({ advisor, reason, inNetwork, isNearby }) => ({
            advisor,
            reason,
            inNetwork,
            isNearby,
          }));

        setMatches(enrichedPrimary);
        setFallbackMatches(secondary);
      } catch {
        if (ticket === sequence.current && context.isCurrent() && !controller.signal.aborted) {
          setError("Recommendations could not be loaded. Please try again.");
        }
      } finally {
        if (ticket === sequence.current && context.isCurrent() && !controller.signal.aborted) {
          setBusy(false);
        }
      }
    })();

    return () => controller.abort();
  }, [context, enabled, service, choosing, query, appliedLocation, attempt, personaRisk]);

  const suggestedServices = useMemo(() => {
    if (matches.length > 0 || fallbackMatches.length === 0) return [];
    const pool = fallbackMatches.map((item) => item.advisor);
    return ADVISOR_SERVICES.filter((option) => option.id !== service)
      .map((option) => ({
        id: option.id,
        label: option.service,
        count: matchAdvisorServices(pool, option.id, context.userId).length,
      }))
      .filter((item) => item.count > 0);
  }, [context.userId, fallbackMatches, matches.length, service]);

  const locationSummary = useMemo(() => {
    if (!appliedLocation) return null;
    const countryName =
      ADVISOR_LOCATION_COUNTRIES.find((item) => item.code === appliedLocation.country)?.label ??
      appliedLocation.country;
    if (appliedLocation.kind === "coords") {
      return `${countryName} · GPS`;
    }
    return `${countryName} · ${appliedLocation.postalCode}`;
  }, [appliedLocation]);

  return {
    enabled,
    choosing,
    service,
    busy,
    error,
    matches,
    fallbackMatches,
    suggestedServices,
    country,
    countryMeta,
    setCountry,
    postalInput,
    setPostalInput,
    radiusMiles,
    setRadiusMiles,
    appliedLocation,
    applyPostalLocation,
    clearLocation,
    useDeviceLocation,
    locating,
    locationNote,
    locationSummary,
    networkCount,
    nearbyCount,
    clear,
    dismissChooser,
    choose,
    toggle: () => (enabled ? clear() : void start()),
    retry: () => (service && !choosing ? setAttempt((value) => value + 1) : void start()),
    changeChoice: () => {
      if (saving.current) return;
      sequence.current++;
      abort.current?.abort();
      setChoosing(true);
      setBusy(false);
      setMatches([]);
      setFallbackMatches([]);
      setError(null);
    },
  };
}

export function AdvisorRecommendations({
  controller,
}: {
  controller: ReturnType<typeof useAdvisorRecommendations>;
}) {
  return (
    <KaiControlSurface
      open={controller.enabled && controller.choosing}
      onOpenChange={(open) => {
        if (!open) controller.dismissChooser();
      }}
      title="What do you need help with?"
      description="Choose one area and optionally add your location. We scan your network, nearby directory, and verified advisors."
      surfaceClassName={finance.detail}
      headerTextOverflow="wrap"
    >
      <div className="space-y-4">
        {controller.error ? (
          <p role="alert" className="ui-text-helper-text">
            {controller.error}
          </p>
        ) : null}

        <div className={styles.recommendLocationCard} data-testid="advisor-recommend-location-intake">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-semibold text-foreground">
              Location &amp; network scan (optional)
            </p>
            <ShellActionSurface
              variant="pill"
              className={styles.discoveryAction}
              disabled={controller.locating || controller.busy}
              onClick={controller.useDeviceLocation}
            >
              <MapPinIcon className="size-3.5" aria-hidden />
              {controller.locating ? "Locating…" : "Use my location"}
            </ShellActionSurface>
          </div>
          <div className={styles.recommendLocationGrid}>
            <MorphyCombobox
              aria-label="Advisor country"
              searchPlaceholder="Search country..."
              value={controller.country}
              onValueChange={(next) =>
                controller.setCountry(next as AdvisorCountryCode)
              }
              options={ADVISOR_LOCATION_COUNTRY_OPTIONS}
            />
            <Input
              aria-label="Recommendation postal code"
              placeholder={controller.countryMeta.placeholder}
              maxLength={12}
              value={controller.postalInput}
              onChange={(event) => controller.setPostalInput(event.target.value)}
            />
          </div>
          {controller.locationNote ? (
            <p className="ui-text-helper-text">{controller.locationNote}</p>
          ) : (
            <p className="ui-text-helper-text">
              Your trusted connections and verified platform advisors are always included.
            </p>
          )}
        </div>

        <SettingsGroup embedded density="comfortable" separatorInset>
          {ADVISOR_SERVICES.map((item, index) => (
            <SettingsRow
              key={item.id}
              icon={serviceIcons[index]}
              iconTone="transparent"
              title={item.label}
              chevron
              disabled={controller.busy}
              onClick={() => void controller.choose(item.id)}
            />
          ))}
        </SettingsGroup>
        {controller.busy ? (
          <p role="status" className="ui-text-helper-text">
            Saving your choice…
          </p>
        ) : null}
      </div>
    </KaiControlSurface>
  );
}
