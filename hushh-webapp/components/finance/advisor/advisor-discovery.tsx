"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { Input } from "@/components/ui/input";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { ConnectPersonRow } from "@/components/connect/connect-person-row";
import { ConnectionPersonAvatar } from "@/components/connections/connection-person-avatar";
import { Map as MapPinIcon, Search as SearchIcon, X } from "@/components/icons";
import { advisorRequest } from "@/lib/advisor-review/service";
import type { AdvisorCandidate } from "@/lib/advisor-review/contract";
import { advisorServiceLabel } from "@/lib/advisor-review/matching";
import {
  advisorMatchesCountry,
  buildAdvisorPersonaFitLine,
  formatAdvisorNumericFee,
  formatAdvisorRatingState,
  rankAdvisorsWithScores,
  type AdvisorPersonaKind,
  type AdvisorPortfolioSignals,
} from "@/lib/advisor-review/persona-ranking";
import { buildPersonProfileRoute } from "@/lib/navigation/routes";
import type { FinanceShareContext } from "@/lib/services/finance-sharing-service";
import type { AdvisorSearchResult } from "@/lib/services/advisor-directory-service";
import { SegmentedTabs } from "@hushh/morphy/ui";
import { MorphyCombobox } from "@hushh/morphy/ui/searchable-combobox";
import {
  ADVISOR_LOCATION_COUNTRY_OPTIONS,
  AdvisorRecommendations,
  useAdvisorRecommendations,
  type AdvisorCountryCode,
} from "./advisor-recommendations";
import finance from "@/components/finance/shared/finance-workspace.module.css";
import styles from "./advisor-review.module.css";

type Result = { items: AdvisorCandidate[]; directory: AdvisorSearchResult | null; hasMore: boolean };
type Search =
  | { scope: "connections" }
  | { scope: "global"; query: string }
  | ({ scope: "nearby"; radiusMiles: number } & ({ postalCode: string } | { latitude: number; longitude: number }));
type Tab = "connections" | "nearby" | "all";

const SEARCH_RADIUS_OPTIONS_MILES = [
  { value: "0.25", label: "0.25 miles" },
  { value: "1", label: "1 mile" },
  { value: "5", label: "5 miles" },
  { value: "25", label: "25 miles" },
] as const;

const SEARCH_RADIUS_OPTIONS_KM = [
  { value: "1", label: "1.6 km" },
  { value: "5", label: "8 km" },
  { value: "10", label: "16 km" },
  { value: "25", label: "40 km" },
] as const;

export function AdvisorDiscovery({
  context,
  onChoose,
  persona = null,
  portfolioSignals,
}: {
  context: FinanceShareContext;
  onChoose: (person: AdvisorCandidate) => void;
  persona?: AdvisorPersonaKind | string | null;
  portfolioSignals?: AdvisorPortfolioSignals;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const [tab, setTab] = useState<Tab>("all");
  const [query, setQuery] = useState("");
  const [settledQuery, setSettledQuery] = useState("");
  const [nearbyCountry, setNearbyCountry] = useState<AdvisorCountryCode>("US");
  const [countryTouched, setCountryTouched] = useState(false);
  const [postalCode, setPostal] = useState("");
  const [radius, setRadius] = useState("5");
  const [result, setResult] = useState<(Result & { search: Search; page: number }) | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const recommendations = useAdvisorRecommendations(context, settledQuery);
  const run = useRef(0);
  const pending = useRef(false);
  const abort = useRef<AbortController | null>(null);
  const failed = useRef<{ criteria: Search; page: number } | null>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const dedupeAdvisors = useCallback((list: AdvisorCandidate[]) => {
    const seenRefs = new Set<string>();
    const seenIdentity = new Set<string>();
    const out: AdvisorCandidate[] = [];
    for (const person of list) {
      const ref = String(person.personRef || "").trim();
      const crd = String(person.crd || "").trim().toLowerCase();
      const name = String(person.name || "").trim().toLowerCase().replace(/\s+/g, " ");
      const bio = String(person.bio || "").trim().toLowerCase().replace(/\s+/g, " ");
      const identityKey = name
        ? crd
          ? `crd:${crd}::${name}`
          : bio
            ? `bio:${name}::${bio}`
            : ""
        : "";
      if (ref && seenRefs.has(ref)) continue;
      if (identityKey && seenIdentity.has(identityKey)) continue;
      if (ref) seenRefs.add(ref);
      if (identityKey) seenIdentity.add(identityKey);
      out.push(person);
    }
    return out;
  }, []);
  const cancel = useCallback(() => {
    run.current++;
    abort.current?.abort();
    pending.current = false;
  }, []);
  const reset = useCallback(() => {
    cancel();
    failed.current = null;
    setBusy(false);
    setResult(null);
    setError(null);
  }, [cancel]);
  useEffect(() => {
    const timer = setTimeout(() => setSettledQuery(query.trim()), 250);
    return () => clearTimeout(timer);
  }, [query]);
  const search = useCallback(async (criteria: Search, page = 1) => {
    if (pending.current || !context.isCurrent()) return;
    pending.current = true;
    const version = ++run.current;
    const controller = new AbortController();
    abort.current?.abort();
    abort.current = controller;
    setBusy(true);
    setError(null);
    failed.current = null;
    if (page === 1) setResult(null);
    try {
      const value = await advisorRequest<Result>(
        context,
        "/candidates",
        "POST",
        { ...criteria, page },
        controller.signal,
      );
      if (context.isCurrent() && run.current === version && !controller.signal.aborted) {
        setResult(previous => ({
          ...value,
          items: page === 1
            ? dedupeAdvisors(value.items)
            : dedupeAdvisors([...(previous?.items ?? []), ...value.items]),
          search: criteria, page,
        }));
      }
    } catch (caughtError) {
      if (context.isCurrent() && run.current === version && !controller.signal.aborted) {
        failed.current = { criteria, page };
        const message =
          caughtError instanceof Error && caughtError.message.trim()
            ? caughtError.message.trim()
            : "Advisors could not be loaded. Please try again.";
        setError(message);
      }
    } finally {
      if (run.current === version && !controller.signal.aborted) {
        pending.current = false;
        setBusy(false);
      }
    }
  }, [context, dedupeAdvisors]);
  useEffect(() => {
    reset();
    if (!recommendations.enabled) {
      if (tab === "connections") void search({ scope: "connections" });
      if (tab === "all") void search({ scope: "global", query: settledQuery });
    }
    return cancel;
  }, [tab, settledQuery, recommendations.enabled, search, reset, cancel]);
  useEffect(() => {
    if (tab !== "all" || recommendations.enabled || !result?.hasMore || busy || error || query.trim() !== settledQuery) return;
    const node = sentinel.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting) && !pending.current)
        void search(result.search, result.page + 1);
    }, { root: node.closest("[data-task-region='body']"), rootMargin: "120px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, [tab, recommendations.enabled, result, busy, error, query, settledQuery, search]);

  const browse = (next: Tab) => {
    if (next === tab && !recommendations.enabled) return;
    if (!recommendations.clear()) return;
    reset();
    setQuery("");
    setSettledQuery("");
    setTab(next);
  };
  const locate = () => {
    if (!navigator.geolocation) { setError("Location is unavailable. Enter a postal code instead."); return; }
    reset();
    const version = ++run.current;
    setBusy(true);
    navigator.geolocation.getCurrentPosition(position => {
      if (context.isCurrent() && run.current === version)
        void search({ scope: "nearby", radiusMiles: Number(radius), latitude: position.coords.latitude, longitude: position.coords.longitude });
    }, () => {
      if (run.current === version && context.isCurrent()) {
        setBusy(false);
        setError("Location was not available. Enter a postal code instead.");
      }
    }, { enableHighAccuracy: false, timeout: 10000, maximumAge: 60000 });
  };

  const recommending = tab === "all" && recommendations.enabled;
  const staleQuery = tab === "all" && query.trim() !== settledQuery;
  const loading = (recommending ? recommendations.busy : busy) || staleQuery;
  const failure = recommending ? recommendations.error : error;

  const effectiveSignals = useMemo<AdvisorPortfolioSignals | undefined>(() => {
    const base = portfolioSignals ?? {};
    const explicitRecommendCountry =
      recommendations.appliedLocation?.country ?? (countryTouched ? recommendations.country : null);
    return {
      ...base,
      locality: recommendations.locationSummary ?? base.locality ?? null,
      countryCode: recommending
        ? (explicitRecommendCountry ?? base.countryCode ?? null)
        : tab === "nearby"
          ? nearbyCountry
          : base.countryCode ?? null,
    };
  }, [countryTouched, nearbyCountry, portfolioSignals, recommendations.appliedLocation?.country, recommendations.country, recommendations.locationSummary, recommending, tab]);

  const rawPrimaryMatchedRows = recommending
    ? rankAdvisorsWithScores(
        dedupeAdvisors(recommendations.matches.map(match => match.advisor)),
        persona,
        effectiveSignals,
      ).map(({ advisor, rank, score }) => {
        const match = recommendations.matches.find(item => item.advisor.personRef === advisor.personRef);
        return {
          person: advisor,
          description: match?.reason || advisor.bio || "Verified advisor",
          rank,
          score,
          isServiceMatch: true,
        };
      })
    : [];
  const activeCountryFilter = recommendations.appliedLocation?.country ?? (countryTouched ? recommendations.country : null);
  const countryScopedFilteringActive = Boolean(
    recommending && activeCountryFilter && activeCountryFilter !== "GLOBAL" && activeCountryFilter !== "US",
  );
  const primaryMatchedRows = countryScopedFilteringActive && activeCountryFilter
    ? rawPrimaryMatchedRows.filter((row) => advisorMatchesCountry(row.person, activeCountryFilter))
    : rawPrimaryMatchedRows;
  const remoteCountryPrimaryRows = countryScopedFilteringActive && activeCountryFilter
    ? rawPrimaryMatchedRows.filter((row) => !advisorMatchesCountry(row.person, activeCountryFilter))
    : [];
  const primaryRefSet = new Set(primaryMatchedRows.map(item => item.person.personRef));
  const fallbackRecommendedRows = recommending
    ? [
        ...remoteCountryPrimaryRows,
        ...rankAdvisorsWithScores(
          dedupeAdvisors(recommendations.fallbackMatches.map(match => match.advisor))
            .filter(
              (advisor) =>
                !primaryRefSet.has(advisor.personRef) &&
                !remoteCountryPrimaryRows.some((r) => r.person.personRef === advisor.personRef),
            ),
          persona,
          effectiveSignals,
        ).map(({ advisor, rank, score }) => {
          const match = recommendations.fallbackMatches.find(item => item.advisor.personRef === advisor.personRef);
          return {
            person: advisor,
            description: match?.reason || advisor.bio || "Verified advisor",
            rank,
            score,
            isServiceMatch: false,
          };
        }),
      ]
    : [];
  const rankedBrowseEntries = !recommending
    ? rankAdvisorsWithScores(result?.items ?? [], persona, effectiveSignals)
    : [];
  const browseRows = rankedBrowseEntries.map(({ advisor: person, rank, score }) => ({
    person,
    description: person.bio || "Verified advisor",
    rank,
    score,
    isServiceMatch: false,
  }));
  const totalRenderedRows = recommending
    ? primaryMatchedRows.length + fallbackRecommendedRows.length
    : browseRows.length;

  const renderPersonRow = ({
    person,
    description,
    rank,
    score,
    isServiceMatch = false,
  }: {
    person: AdvisorCandidate;
    description: string;
    rank: number;
    score: number;
    isServiceMatch?: boolean;
  }) => {
    const notCurrentlyRegistered = /\bnot\s+currently\s+registered\b|\bunregistered\b|\binactive\b/i.test(
      `${person.firmName || ""} ${(person as { regulatorStatus?: string | null }).regulatorStatus || ""}`,
    );
    const regLabel = person.crd
      ? `CRD ${person.crd}`
      : notCurrentlyRegistered
        ? "IAPD record"
        : person.regulator
          ? `${person.regulator} verified`
          : "Verified advisor";
    const feeLabel = formatAdvisorNumericFee(person);
    const ratingLabel = formatAdvisorRatingState(person, notCurrentlyRegistered);
    const personaFitLine = buildAdvisorPersonaFitLine(person, persona, portfolioSignals);
    const fitBadge =
      notCurrentlyRegistered
        ? null
        : isServiceMatch
          ? primaryMatchedRows.length > 1
            ? `Service match #${rank}`
            : "Matches selected service"
          : totalRenderedRows > 1 && rank === 1 && !recommending
            ? `Best match · Fit ${Math.max(1, Math.min(99, Math.round(score)))}`
            : totalRenderedRows > 1
              ? `#${rank} · Fit ${Math.max(1, Math.min(99, Math.round(score)))}`
              : null;
    const trustParts = [
      person.firmName || null,
      regLabel,
      feeLabel,
      person.locality || null,
      ratingLabel,
    ].filter(Boolean);

    return (
      <ConnectPersonRow
        key={person.personRef}
        testId="advisor-person-row"
        leadingInteractive
        leading={
          <ConnectionPersonAvatar
            label={person.name}
            personRef={person.personRef}
            verified={person.verified && !notCurrentlyRegistered}
            size="compact"
          />
        }
        title={person.name}
        description={
          <span className="block space-y-0.5 whitespace-normal break-words">
            <span
              className="block whitespace-normal break-words leading-snug text-[11px] font-medium text-foreground/80"
              data-testid="advisor-trust-metadata"
            >
              {trustParts.join(" · ")}
            </span>
            <span
              className="block whitespace-normal break-words leading-snug text-[11px] font-medium text-primary/90"
              data-testid="advisor-persona-fit-line"
            >
              {fitBadge ? `${fitBadge} · ${personaFitLine}` : personaFitLine}
            </span>
            <span className="line-clamp-2 whitespace-normal break-words ui-text-helper-text">
              {person.ready ? description : "Secure introduction unavailable"}
            </span>
          </span>
        }
        onOpen={() => router.push(buildPersonProfileRoute(person.personRef, { from: pathname }))}
        openLabel={`Open ${person.name} profile`}
        trailing={
          <ShellActionSurface
            variant="pill"
            className={styles.discoveryAction}
            disabled={!person.ready || loading}
            aria-label={`Review introduction with ${person.name}`}
            onClick={() => {
              if (recommendations.clear()) onChoose(person);
            }}
          >
            Review
          </ShellActionSurface>
        }
      />
    );
  };

  if (!context.isCurrent()) return null;

  return (
    <div className={`${finance.detail} ${styles.stack}`}>
      <div
        className={styles.recommendBanner}
        data-active={recommendations.enabled ? "true" : undefined}
        data-testid="advisor-recommend-banner"
      >
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="text-xs font-semibold text-foreground">
            {recommending ? "Personalized matches" : "Match an advisor to your goal"}
          </p>
          <p className="ui-text-helper-text">
            {recommending && recommendations.service
              ? [
                  advisorServiceLabel(recommendations.service),
                  recommendations.networkCount > 0
                    ? `${recommendations.networkCount} in network`
                    : "Scanned network",
                  recommendations.locationSummary ?? "Verified directory",
                ].join(" · ")
              : "Scan your connections, nearby location, and verified specialists in one tap."}
          </p>
        </div>
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
          {recommending && recommendations.service ? (
            <ShellActionSurface
              variant="pill"
              className={styles.discoveryAction}
              onClick={recommendations.changeChoice}
            >
              Change choice
            </ShellActionSurface>
          ) : null}
          <ShellActionSurface
            variant="pill"
            aria-pressed={recommendations.enabled}
            data-voice-control-id="finance_recommend_advisor"
            className={`${styles.discoveryAction}${!recommendations.enabled ? ` ${styles.handshakePrimary}` : ""}`}
            onClick={() => {
              if (tab !== "all") {
                reset();
                setTab("all");
              }
              recommendations.toggle();
            }}
          >
            Recommend advisor
          </ShellActionSurface>
        </div>
      </div>

      {recommending && !recommendations.choosing ? (
        <form
          className={styles.recommendInlineScope}
          data-testid="advisor-recommend-scope-bar"
          onSubmit={(event) => {
            event.preventDefault();
            const trimmedPostal = recommendations.postalInput.trim();
            if (recommendations.country === "US" && !/^\d{5}(?:-\d{4})?$/.test(trimmedPostal)) {
              setError("Enter a valid 5-digit US ZIP code (e.g. 98033).");
              return;
            }
            if (recommendations.country === "IN" && !/^\d{6}$/.test(trimmedPostal)) {
              setError("Enter a valid 6-digit Indian PIN code (e.g. 560001).");
              return;
            }
            setError(null);
            recommendations.applyPostalLocation();
          }}
        >
          <div className={styles.recommendLocationGrid}>
            <div className="space-y-1">
              <label className="block text-[11px] font-medium text-muted-foreground">Country</label>
              <MorphyCombobox
                aria-label="Recommendation country"
                searchPlaceholder="Search country..."
                value={recommendations.country}
                onValueChange={(next) => {
                  setError(null);
                  setCountryTouched(true);
                  recommendations.setCountry(next as AdvisorCountryCode);
                }}
                options={ADVISOR_LOCATION_COUNTRY_OPTIONS}
              />
            </div>
            <div className="space-y-1">
              <label className="block text-[11px] font-medium text-muted-foreground">
                {recommendations.countryMeta.postalLabel}
              </label>
              <Input
                aria-label="Recommendation ZIP or PIN code"
                placeholder={recommendations.countryMeta.placeholder}
                maxLength={12}
                value={recommendations.postalInput}
                onChange={(event) => {
                  setError(null);
                  recommendations.setPostalInput(event.target.value);
                }}
              />
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <ShellActionSurface
                type="submit"
                variant="pill"
                className={`${styles.discoveryAction} disabled:opacity-45 disabled:cursor-not-allowed`}
                disabled={loading || recommendations.postalInput.trim().length < 3}
              >
                Apply location
              </ShellActionSurface>
              <ShellActionSurface
                variant="pill"
                className={styles.discoveryAction}
                disabled={loading || recommendations.locating}
                onClick={recommendations.useDeviceLocation}
              >
                <MapPinIcon className="size-3.5" aria-hidden />
                {recommendations.locating ? "Locating…" : "Use my location"}
              </ShellActionSurface>
              {recommendations.appliedLocation ? (
                <ShellActionSurface
                  variant="pill"
                  className={styles.discoveryAction}
                  onClick={recommendations.clearLocation}
                >
                  Clear location
                </ShellActionSurface>
              ) : null}
            </div>
            {recommendations.locationNote ? (
              <span className="ui-text-helper-text">{recommendations.locationNote}</span>
            ) : null}
          </div>
        </form>
      ) : null}

      <SegmentedTabs value={tab} options={[
        { value: "all", label: "All" },
        { value: "nearby", label: "Nearby" },
        { value: "connections", label: "Network" },
      ]} onValueChange={value => browse(value as Tab)} />
      {tab === "all" ? (
        <div className={finance.toolbar}>
          <div className="relative min-w-0 flex-1">
            <SearchIcon aria-hidden className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input aria-label="Advisor name" placeholder={recommending ? "Filter matched advisors" : "Search advisors"} maxLength={100} value={query}
              className={`pl-10 ${query ? "pr-11" : "pr-3.5"}`}
              onChange={event => { setQuery(event.target.value); }} />
            {query ? (
              <ShellActionSurface
                variant="icon"
                aria-label="Clear search"
                wrapperClassName="absolute right-1 top-1/2 -translate-y-1/2"
                onClick={() => setQuery("")}
              >
                <X className="size-4" />
              </ShellActionSurface>
            ) : null}
          </div>
        </div>
      ) : null}
      {tab === "nearby" ? <>
        <div className="space-y-2">
          <MorphyCombobox
            aria-label="Country"
            value={nearbyCountry}
            onValueChange={(value) => {
              setError(null);
              setNearbyCountry(value as AdvisorCountryCode);
            }}
            options={ADVISOR_LOCATION_COUNTRY_OPTIONS}
            className="w-full"
          />
          {nearbyCountry !== "US" ? (
            <p className="ui-text-helper-text text-muted-foreground" role="status">
              Nearby office search currently covers US FINRA ZIP codes. Switch to All to browse verified advisors serving India and cross-border clients, or choose United States to search by US ZIP code.
            </p>
          ) : (
            <>
              <form className={styles.row} onSubmit={event => {
                event.preventDefault();
                const trimmed = postalCode.trim();
                if (!/^\d{5}(?:-\d{4})?$/.test(trimmed)) {
                  setError("Enter a valid 5-digit US ZIP code (e.g. 98033).");
                  return;
                }
                reset();
                void search({ scope: "nearby", postalCode: trimmed, radiusMiles: Number(radius) });
              }}>
                <Input aria-label="Postal code" placeholder="US ZIP code (e.g. 98033)" maxLength={12} value={postalCode} onChange={event => { setError(null); setPostal(event.target.value); }} />
                <MorphyCombobox
                  aria-label="Search radius"
                  value={radius}
                  onValueChange={setRadius}
                  options={nearbyCountry === "US" ? SEARCH_RADIUS_OPTIONS_MILES : SEARCH_RADIUS_OPTIONS_KM}
                  className="w-auto min-w-[7.75rem] shrink-0"
                />
                <ShellActionSurface type="submit" variant="pill" className={`${styles.discoveryAction} disabled:opacity-45 disabled:cursor-not-allowed`} disabled={busy || postalCode.trim().length < 5}>Search nearby</ShellActionSurface>
              </form>
              <ShellActionSurface variant="pill" className={styles.discoveryAction} disabled={busy} onClick={locate}>Use my location</ShellActionSurface>
              {!result && !busy && !error ? (
                <p className="rounded-xl border border-border/60 bg-muted/35 px-3.5 py-2.5 text-xs text-muted-foreground" data-testid="advisor-nearby-initial-prompt">
                  Enter a 5-digit US ZIP code or tap <strong>Use my location</strong> to discover nearby FINRA-registered advisors.
                </p>
              ) : null}
            </>
          )}
        </div>
      </> : null}
      {tab === "connections" && !loading && totalRenderedRows > 0 ? (
        <p className="ui-text-helper-text text-muted-foreground" role="status">
          Showing {totalRenderedRows} verified {totalRenderedRows === 1 ? "advisor" : "advisors"} in your connected network. Switch to All to browse every verified advisor.
        </p>
      ) : null}
      {loading ? <p role="status" className="ui-text-helper-text">Finding advisors…</p> : null}
      {failure && !recommendations.choosing ? <div role="alert">
        <p className="ui-text-helper-text">{failure}</p>
        <ShellActionSurface variant="pill" className={styles.discoveryAction} onClick={() => {
          if (recommending) recommendations.retry();
          else if (failed.current) void search(failed.current.criteria, failed.current.page);
        }}>Try again</ShellActionSurface>
      </div> : null}

      {!loading && !failure && recommending && !recommendations.choosing && primaryMatchedRows.length === 0 && fallbackRecommendedRows.length > 0 ? (
        <div className={styles.recommendFallbackNotice} role="status" data-testid="advisor-recommend-fallback-notice">
          <p className="ui-text-helper-text">
            No advisors offering this service match your search yet. Showing verified advisors available for a portfolio review:
          </p>
          {recommendations.suggestedServices.length > 0 ? (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              {recommendations.suggestedServices.map((item) => (
                <ShellActionSurface
                  key={item.id}
                  variant="pill"
                  className={styles.discoveryAction}
                  onClick={() => void recommendations.choose(item.id)}
                >
                  Match {item.label} ({item.count})
                </ShellActionSurface>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      <div aria-busy={loading}>
        {recommending ? (
          <>
            {primaryMatchedRows.map(renderPersonRow)}
            {fallbackRecommendedRows.length > 0 ? (
              <div className="space-y-1">
                {countryScopedFilteringActive ? (
                  <p className="pt-2 text-xs font-semibold text-muted-foreground" data-testid="advisor-remote-region-heading">
                    {primaryMatchedRows.length > 0
                      ? "Other remote / international advisors"
                      : `No advisors registered in ${recommendations.countryMeta.label} matched yet; showing remote / US verified advisors`}
                  </p>
                ) : primaryMatchedRows.length > 0 ? (
                  <p className="pt-2 text-xs font-semibold text-muted-foreground">
                    Other verified advisors available
                  </p>
                ) : (
                  <p className="pt-1 text-xs font-semibold text-muted-foreground">
                    Available verified advisors
                  </p>
                )}
                {fallbackRecommendedRows.map(renderPersonRow)}
              </div>
            ) : null}
          </>
        ) : (
          browseRows.map(renderPersonRow)
        )}
        {tab === "all" && !recommending && result?.hasMore ? <div ref={sentinel} data-testid="advisor-list-sentinel" className="h-px" /> : null}
      </div>

      {!loading && !failure && totalRenderedRows === 0 && !recommendations.choosing && (recommending || result) ? <p role="status" className="ui-text-helper-text">
        {recommending ? "No advisors offering this service match your search yet. Try another service or clear your search."
          : tab === "connections" ? "No verified advisors in your network yet. Try All or Nearby." : "No eligible advisors found."}
      </p> : null}
      {recommending && !recommendations.choosing ? <p className="ui-text-helper-text">Matches are based on stated services. Equal matches are tied.</p> : null}
      {tab !== "all" && result?.hasMore && totalRenderedRows > 0 ? <ShellActionSurface variant="pill" className={styles.discoveryAction} disabled={busy} onClick={() => void search(result.search, result.page + 1)}>Load more advisors</ShellActionSurface> : null}
      {result?.directory && totalRenderedRows > 0 ? <div className={styles.notice}>
        <p className="ui-text-helper-text">Office distances are approximate. {result.directory.meta.radiusAdjusted ? "The directory adjusted the requested radius." : ""} Directory-only profiles cannot receive an in-app request.</p>
        <a href={result.directory.attribution.sourceUrl} target="_blank" rel="noreferrer">{result.directory.attribution.source}</a><span> · </span>
        <a href={result.directory.attribution.termsUrl} target="_blank" rel="noreferrer">Directory terms</a>
        <p className="ui-text-caption">{result.directory.attribution.notice} {result.directory.attribution.errorReporting} Retrieved {result.directory.attribution.retrievedAt}.</p>
      </div> : null}
      <AdvisorRecommendations controller={recommendations} />
    </div>
  );
}
