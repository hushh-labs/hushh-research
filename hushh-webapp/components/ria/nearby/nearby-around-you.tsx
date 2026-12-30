"use client";

/**
 * "Around you" — public-association records near a place the advisor chose.
 *
 * Two things this screen has to get right.
 *
 * Coverage honesty: only one market is approved, so most locations return a
 * normal success with an empty list. That is an answer, not a failure, and each
 * shape of it offers the one move that helps — pick a different place.
 *
 * Restraint: the location form used to sit at the top of every visit, and the
 * filters offered four facets where the data supports one. Both are summoned
 * now, not presented.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useUnlockedDisplay } from "@/lib/cache/use-sealed-display";
import { Loader2, MapPin, Star, Trash2, UserRound } from "@/components/icons";

import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import { NearbyFilterBar } from "@/components/ria/nearby/nearby-filters";
import { NearbyLocationDialog } from "@/components/ria/nearby/nearby-location-dialog";
import { NearbyRecordSheet } from "@/components/ria/nearby/nearby-record-sheet";
import { useAuth } from "@/hooks/use-auth";
import { useCurrentLocation } from "@/lib/one-location/use-current-location";
import { Button } from "@hushh/morphy/ui/button";
import { MUTED_TEXT, SUBCARD_SURFACE } from "@hushh/morphy/tokens/surfaces";
import {
  DEFAULT_NEARBY_FILTERS,
  NwsNearbyService,
  availableGrades,
  availableTags,
  formatScore,
  laneCounts as computeLaneCounts,
  type NearbyAnchor,
  type NearbyDiscoverResult,
  type NearbyFilters,
  type NearbyRecord,
  type NearbyShortlistEntry,
} from "@/lib/services/nws-nearby-service";
import { cn } from "@/lib/utils";

/** Enough to judge a place at a glance; the ranking decides which five. */
const VISIBLE_RECORDS = 5;

/** One line per state. The reason code decides which; the advisor reads six words. */
const COVERAGE_COPY: Record<string, string> = {
  NO_APPROVED_MARKET_DATA: "No records here yet.",
  COUNTRY_CONTEXT_DOES_NOT_MATCH_APPROVED_MARKET: "That country doesn't match this area.",
  // Not "no map for this country": the US map is loaded, and thousands of real
  // deliverable ZIPs — PO-box-only and point ZIPs among them — are simply not
  // census areas. Blaming the country would send an advisor whose own mail ZIP
  // is one of them looking for a fault that does not exist.
  POSTAL_CODE_NOT_IN_GEOGRAPHY_INDEX: "That postcode isn't mapped.",
};

/**
 * The national index labels itself, not the place.
 *
 * Every US postcode now resolves, and the market label that comes back with one
 * is the name of the index rather than anywhere an advisor recognises. Their own
 * search term is the more useful heading.
 */
const NATIONAL_MARKET_ID = "us-national-public-association";

function personIdFromShortlist(entry: NearbyShortlistEntry): string {
  return entry.target_key.replace(/^nws:/, "");
}

function profileText(
  profile: Record<string, unknown>,
  key: string,
): string | null {
  const value = profile[key];
  return typeof value === "string" && value.trim() ? value : null;
}

function profileNumber(
  profile: Record<string, unknown>,
  key: string,
): number | null {
  const value = profile[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function recordFromShortlistEntry(entry: NearbyShortlistEntry): NearbyRecord {
  const profile = entry.profile ?? {};
  const personId = personIdFromShortlist(entry);
  return {
    rank: null,
    personId,
    displayName: profileText(profile, "displayName"),
    headline: profileText(profile, "headline"),
    organization: profileText(profile, "organization"),
    lane: null,
    globalNws: profileNumber(profile, "globalNws"),
    nearbyRankScore: profileNumber(profile, "nearbyRankScore"),
    scoreStatus: null,
    scoreKind: null,
    rankingBasis: null,
    confidence: {
      score: null,
      grade: null,
    },
    publicLocation: {
      label: profileText(profile, "locationLabel"),
      associationKind: null,
      granularity: null,
      distanceBand: null,
      note: null,
    },
    scoreBreakdown: null,
    reasons: [],
    warnings: [],
    tags: [],
    revalidationRequired: false,
    evidence: null,
    associationContext: null,
    sources: [],
    modelVersion: profileText(profile, "modelVersion"),
  };
}

export function NearbyAroundYou() {
  const { user, userId } = useAuth();
  const userRef = useRef(user);
  userRef.current = user;
  const location = useCurrentLocation();

  const [anchor, setAnchor] = useState<NearbyAnchor | null>(null);
  const [filters, setFilters] = useState<NearbyFilters>(DEFAULT_NEARBY_FILTERS);
  const [result, setResult] = useState<NearbyDiscoverResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<NearbyRecord | null>(null);
  const [shortlisted, setShortlisted] = useState<Set<string>>(new Set());
  const [shortlistEntries, setShortlistEntries] = useState<NearbyShortlistEntry[]>([]);
  const [shortlistRead, setShortlistRead] = useState(false);
  const savedShortlist = useUnlockedDisplay(userId, "prospect-shortlist", shortlistRead ? shortlistEntries : null);
  const shownShortlist = shortlistRead ? shortlistEntries : savedShortlist ?? shortlistEntries;
  const [shortlistChecking, setShortlistChecking] = useState(false);
  const shortlistLoading = shortlistChecking && !shownShortlist.length;
  const [pickerOpen, setPickerOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const requestSeq = useRef(0);
  // Read at fetch time rather than depended on, so a lane change — which must
  // not refetch — cannot drag stale filters into the request either.
  const filtersRef = useRef(filters);
  filtersRef.current = filters;

  // A granted position becomes the anchor, but never overrides a place the
  // advisor typed — a late GPS fix would otherwise move them somewhere else.
  useEffect(() => {
    if (!location.snapshot) return;
    const latitude = Number(location.snapshot.latitude.toFixed(2));
    const longitude = Number(location.snapshot.longitude.toFixed(2));
    setAnchor((current) => {
      if (current?.kind === "postal") return current;
      // Match discovery's existing coarse-coordinate contract. GPS jitter
      // within the same search area must not reload a usable result list.
      if (current?.latitude === latitude && current.longitude === longitude) {
        return current;
      }
      return { kind: "coords", latitude, longitude };
    });
  }, [location.snapshot]);

  // Lane is deliberately NOT sent upstream. Every record carries its lane, so
  // filtering client-side is exactly equivalent to the server's own lane filter
  // — and it keeps one unfiltered response to count lanes from. Sector stays
  // server-side, where its subset semantics live.
  const runSearch = useCallback(
    async (nextAnchor: NearbyAnchor, nextFilters: NearbyFilters) => {
      const seq = ++requestSeq.current;
      setLoading(true);
      setError(null);
      try {
        const idToken = await userRef.current?.getIdToken();
        if (seq !== requestSeq.current) return;
        if (!idToken) throw new Error("Sign in to find nearby records.");
        const response = await NwsNearbyService.discover({
          idToken,
          anchor: nextAnchor,
          filters: { ...nextFilters, lanes: [] },
        });
        if (seq !== requestSeq.current) return;
        setResult(response);
      } catch (caught) {
        if (seq !== requestSeq.current) return;
        setError(caught instanceof Error ? caught.message : "Nearby is unavailable.");
        setResult(null);
      } finally {
        if (seq === requestSeq.current) setLoading(false);
      }
    },
    [],
  );

  // Held in a ref so a re-render cannot retrigger the fetch. runSearch closes
  // over `user`, and an auth object whose identity changes each render would
  // otherwise put this effect in a request loop.
  const runSearchRef = useRef(runSearch);
  useEffect(() => {
    runSearchRef.current = runSearch;
  }, [runSearch]);

  useEffect(() => {
    if (!anchor) return;
    void runSearchRef.current(anchor, filtersRef.current);
    // Lane changes never refetch — they filter what is already on screen.
  }, [anchor, filters.tag, filters.radiusKm, filters.minimumConfidenceGrade]);

  useEffect(() => () => { requestSeq.current += 1; }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      setShortlistChecking(true);
      setShortlistRead(false);
      try {
        const idToken = await userRef.current?.getIdToken();
        if (!idToken || cancelled) return;
        const entries = await NwsNearbyService.listShortlist({ idToken });
        if (cancelled) return;
        const activeEntries = entries.filter((e) => e.status === "shortlisted");
        setShortlistEntries(activeEntries);
        setShortlistRead(true);
        setShortlisted(new Set(activeEntries.map(personIdFromShortlist)));
      } catch {
        // A shortlist that will not load must not block discovery.
      } finally {
        if (!cancelled) setShortlistChecking(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [userId]);

  const all = useMemo(() => result?.results ?? [], [result?.results]);
  const laneCounts = useMemo(() => computeLaneCounts(all), [all]);
  const tags = useMemo(() => availableTags(all), [all]);
  const grades = useMemo(() => availableGrades(all), [all]);
  const records = useMemo(() => {
    const lane = filters.lanes[0];
    return lane ? all.filter((r) => r.lane === lane) : all;
  }, [all, filters.lanes]);

  // The service answers with everything it has. Rendering all of it turns a
  // ranked shortlist into a scroll, and the ranking is the product — the top
  // few are the ones worth an advisor's attention. The rest stay one tap away.
  const visible = useMemo(
    () => (expanded ? records : records.slice(0, VISIBLE_RECORDS)),
    [records, expanded],
  );
  const hidden = records.length - visible.length;

  // Collapse again whenever the result set changes underneath, so a filter
  // change never lands the advisor halfway down an expanded list.
  useEffect(() => {
    setExpanded(false);
  }, [anchor, filters.lanes, filters.tag]);

  const handleShortlist = useCallback(
    async (record: NearbyRecord) => {
      const idToken = await user?.getIdToken();
      if (!idToken) return;
      const already = shortlisted.has(record.personId);
      setShortlisted((current) => {
        const next = new Set(current);
        if (already) next.delete(record.personId);
        else next.add(record.personId);
        return next;
      });
      try {
        const entry = await NwsNearbyService.shortlist({
          idToken,
          record,
          action: already ? "pass" : "shortlist",
        });
        setShortlistEntries((current) => {
          const personId = record.personId;
          const withoutRecord = current.filter((item) => personIdFromShortlist(item) !== personId);
          return already || entry.status !== "shortlisted" ? withoutRecord : [entry, ...withoutRecord];
        });
      } catch {
        setShortlisted((current) => {
          const next = new Set(current);
          if (already) next.add(record.personId);
          else next.delete(record.personId);
          return next;
        });
      }
    },
    [shortlisted, user],
  );

  const handleRemoveShortlistEntry = useCallback(
    async (entry: NearbyShortlistEntry) => {
      const idToken = await user?.getIdToken();
      if (!idToken) return;
      const record = recordFromShortlistEntry(entry);
      const personId = record.personId;
      const previousEntries = shownShortlist;
      setShortlistEntries(
        previousEntries.filter((item) => personIdFromShortlist(item) !== personId),
      );
      setShortlisted((current) => {
        const next = new Set(current);
        next.delete(personId);
        return next;
      });
      try {
        await NwsNearbyService.shortlist({ idToken, record, action: "pass" });
      } catch {
        setShortlistEntries(previousEntries);
        setShortlisted((current) => {
          const next = new Set(current);
          next.add(personId);
          return next;
        });
      }
    },
    [shownShortlist, user],
  );

  const picker = (
    <NearbyLocationDialog
      open={pickerOpen}
      onOpenChange={setPickerOpen}
      onAnchor={(next) => {
        setFilters(DEFAULT_NEARBY_FILTERS);
        setResult(null);
        setAnchor(next);
      }}
    />
  );

  // Nothing chosen yet: one action, one quiet alternative.
  if (!anchor) {
    return (
      <SettingsGroupStack>
        <ShortlistedProspects
          entries={shownShortlist}
          loading={shortlistLoading}
          onRemove={handleRemoveShortlistEntry}
        />
        <SettingsGroup>
          <div className="flex flex-col items-center gap-3 p-8 text-center">
            <MapPin className="h-5 w-5 text-muted-foreground" aria-hidden />
            <p className="type-headline">Look around a place</p>
            <Button
              type="button"
              variant="blue-gradient"
              effect="fill"
              size="lg"
              disabled={location.status === "locating"}
              onClick={() => void location.request()}
            >
              Use my location
            </Button>
            <button
              type="button"
              onClick={() => setPickerOpen(true)}
              className={cn(MUTED_TEXT, "underline-offset-4 hover:underline")}
            >
              Enter a place
            </button>
          </div>
        </SettingsGroup>
        {picker}
      </SettingsGroupStack>
    );
  }

  const coverage = result?.coverage;
  const covered = coverage?.status === "COVERED";
  const degradedSources = result?.sourceHealth?.degradedSources ?? [];
  const anchorLabel =
    anchor.kind === "postal"
      ? `${anchor.postalCode} ${anchor.countryCode}`
      : `${anchor.latitude.toFixed(2)}, ${anchor.longitude.toFixed(2)}`;
  const place =
    covered && coverage?.marketId !== NATIONAL_MARKET_ID
      ? (coverage?.marketLabel ?? "Covered")
      : anchorLabel;

  return (
    <div className="flex flex-col gap-4">
      <ShortlistedProspects
        entries={shownShortlist}
        loading={shortlistLoading}
        onRemove={handleRemoveShortlistEntry}
      />

      <SettingsGroup>
        <div className="flex items-center justify-between gap-3 px-4 py-3">
          <div className="min-w-0">
            <p className="break-words type-headline">{place}</p>
            {covered ? (
              <p className={MUTED_TEXT}>
                {hidden > 0
                  ? `Top ${visible.length} of ${records.length}`
                  : `${records.length} public ${records.length === 1 ? "record" : "records"}`}
              </p>
            ) : null}
          </div>
          <Button
            type="button"
            variant="none"
            effect="fade"
            size="sm"
            onClick={() => setPickerOpen(true)}
          >
            Change
          </Button>
        </div>

        {covered ? (
          <div className="px-4 pb-4">
            <NearbyFilterBar
              filters={filters}
              onChange={setFilters}
              laneCounts={laneCounts}
              tags={tags}
              grades={grades}
              disabled={loading}
            />
          </div>
        ) : null}
      </SettingsGroup>

      {loading && !records.length ? (
        <SettingsGroup>
          <NearbyLoadingStatus label="Finding nearby records" />
        </SettingsGroup>
      ) : error ? (
        <Quiet title={error} actionLabel="Try again" onAction={() => void runSearch(anchor, filters)} />
      ) : !covered ? (
        <Quiet
          title={COVERAGE_COPY[coverage?.reasonCode ?? ""] ?? "Nothing here yet."}
          actionLabel="Enter a place"
          onAction={() => setPickerOpen(true)}
        />
      ) : records.length === 0 ? (
        <Quiet
          title="No matches."
          actionLabel="Clear filters"
          onAction={() => setFilters(DEFAULT_NEARBY_FILTERS)}
        />
      ) : (
        <SettingsGroup separatorInset>
          {visible.map((record) => (
            <SettingsRow
              key={record.personId}
              icon={UserRound}
              iconTone="blue"
              density="compact"
              chevron
              title={record.displayName ?? "Public record"}
              description={[record.headline, record.organization].filter(Boolean).join(" · ")}
              onClick={() => setSelected(record)}
              trailing={
                <span className="flex items-center gap-2">
                  {shortlisted.has(record.personId) ? (
                    <Star
                      className="h-3.5 w-3.5 fill-current text-[color:var(--app-accent-fg)]"
                      aria-label="Shortlisted"
                    />
                  ) : null}
                  {/* Ranked by nearbyRankScore, so that is the number shown. */}
                  <span className="type-footnote tabular-nums">
                    {formatScore(record.nearbyRankScore)}
                  </span>
                </span>
              }
            />
          ))}
          {hidden > 0 ? (
            <button
              type="button"
              onClick={() => setExpanded(true)}
              className="w-full px-4 py-3 text-left type-footnote text-[color:var(--app-accent-fg)]"
            >
              Show {hidden} more
            </button>
          ) : null}
        </SettingsGroup>
      )}

      {covered && records.length > 0 ? (
        <div className="flex flex-col gap-0.5 px-1">
          <p className={MUTED_TEXT}>Public work associations. Not homes, not net worth.</p>
          {/* Sixty records in one postcode reads like everyone there. It is a
              reviewed set from a stated number of organisations, and saying so
              is the difference between a shortlist and a false census. */}
          {result?.reviewScope && !result.reviewScope.marketCensusComplete ? (
            <p className={MUTED_TEXT}>
              Reviewed from {result.reviewScope.organizationAnchorCount ?? "several"}{" "}
              organisations — not a complete list.
            </p>
          ) : null}
          {/* The national index answers even when one of its two registries is
              stale or down, and a short list looks exactly like a complete one.
              An advisor deciding who to approach in a city should know the
              difference before they conclude a place is thin. */}
          {degradedSources.length > 0 ? (
            <p className={MUTED_TEXT}>
              Partial — {degradedSources.length === 1 ? "a source is" : "sources are"} down.
            </p>
          ) : null}
        </div>
      ) : null}

      <NearbyRecordSheet
        record={selected}
        open={Boolean(selected)}
        onOpenChange={(next) => !next && setSelected(null)}
        onShortlist={handleShortlist}
        capitalAccessNote={result?.financialContext?.capitalAccessNote}
        shortlisted={selected ? shortlisted.has(selected.personId) : false}
      />
      {picker}
    </div>
  );
}

function SettingsGroupStack({ children }: { children: ReactNode }) {
  return <div className="flex flex-col gap-4">{children}</div>;
}

function NearbyLoadingStatus({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-2 px-4 py-5 text-sm text-muted-foreground" aria-busy="true" role="status">
      <Loader2 aria-hidden="true" className="h-4 w-4 shrink-0 motion-safe:animate-spin" />
      <span>{label}</span>
    </div>
  );
}

function ShortlistedProspects({
  entries,
  loading,
  onRemove,
}: {
  entries: NearbyShortlistEntry[];
  loading: boolean;
  onRemove: (entry: NearbyShortlistEntry) => void;
}) {
  return (
    <SettingsGroup
      separatorInset
      title="Shortlisted prospects"
      description={
        entries.length > 0
          ? "Prospects saved from public Around You records."
          : "Star a public record to save it here."
      }
    >
      {loading ? (
        <NearbyLoadingStatus label="Loading saved prospects" />
      ) : entries.length === 0 ? (
        <div className="px-4 py-5">
          <p className="text-sm text-muted-foreground">No shortlisted prospects yet.</p>
        </div>
      ) : (
        entries.map((entry) => {
          const profile = entry.profile ?? {};
          const name = profileText(profile, "displayName") ?? "Public record";
          const detail = [
            profileText(profile, "headline"),
            profileText(profile, "organization"),
            profileText(profile, "locationLabel"),
          ]
            .filter(Boolean)
            .join(" - ");
          return (
            <SettingsRow
              key={entry.id || entry.target_key}
              icon={Star}
              iconTone="orange"
              density="compact"
              title={name}
              description={detail || "Public Around You record"}
              trailingInteractive
              stackTrailingOnMobile
              trailing={
                <Button
                  type="button"
                  variant="none"
                  effect="fade"
                  size="sm"
                  onClick={() => onRemove(entry)}
                  aria-label={`Remove ${name} from shortlisted prospects`}
                >
                  <Trash2 className="mr-2 h-3.5 w-3.5" aria-hidden />
                  Remove
                </Button>
              }
            />
          );
        })
      )}
    </SettingsGroup>
  );
}

function Quiet({
  title,
  actionLabel,
  onAction,
}: {
  title: string;
  actionLabel: string;
  onAction: () => void;
}) {
  return (
    <SettingsGroup>
      <div className={cn(SUBCARD_SURFACE, "flex flex-col items-center gap-3 p-8 text-center")}>
        <p className="type-headline">{title}</p>
        <Button type="button" variant="none" effect="fill" size="sm" onClick={onAction}>
          {actionLabel}
        </Button>
      </div>
    </SettingsGroup>
  );
}
