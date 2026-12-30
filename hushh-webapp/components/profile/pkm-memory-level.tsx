"use client";

import { useMemo, type ReactNode } from "react";
import {
  ChevronLeftIcon as ChevronLeft,
  SpinnerGapIcon as Loader2,
} from "@/components/icons";

import { LongListEnd, useLongList } from "@/components/app-ui/long-list";
import { PkmMemoryRow } from "@/components/profile/pkm-memory-row";
import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import { SurfaceInset } from "@/components/app-ui/surfaces";
import type { PkmMemoryCard, PkmPathSegment } from "@/lib/pkm/pkm-memory-cards";
import { resolvePkmMemoryLevel } from "@/lib/pkm/pkm-memory-level";

/**
 * One generic level of nested Memory browsing, iOS Settings-style. The same
 * component renders every depth; position is driven entirely by `pathStack`, so
 * there is no Level 1 / Level 2 / Level 3 special-casing.
 *
 * Only the current level's immediate children are shown: groups as navigation
 * rows with a child count and a chevron, leaves as title + value. Back moves
 * exactly one segment up (the parent decides what "up" means at the root).
 */
export function PkmMemoryLevel({
  domainKey,
  domainTitle,
  data,
  pathStack,
  loading,
  error,
  sharingImpactError,
  sourceLabel,
  updatedAt,
  onDrill,
  onBack,
  onOpenLeaf,
  sharingControls,
  renderSharingControls,
  coveredRootSegments,
}: {
  domainKey: string;
  domainTitle: string;
  data: Record<string, unknown> | null;
  pathStack: PkmPathSegment[];
  loading: boolean;
  error: boolean;
  sharingImpactError: string | null;
  sourceLabel?: string;
  updatedAt?: string | null;
  onDrill: (segment: PkmPathSegment) => void;
  onBack: () => void;
  onOpenLeaf: (card: PkmMemoryCard) => void;
  sharingControls?: ReactNode;
  renderSharingControls?: (opts: {
    sectionCounts: ReadonlyMap<string, number>;
    onOpenSection: (segment: string) => void;
  }) => ReactNode;
  coveredRootSegments?: ReadonlySet<string>;
}) {
  const level = useMemo(
    () =>
      resolvePkmMemoryLevel({
        domainKey,
        domainTitle,
        data,
        pathStack,
        sourceLabel,
        updatedAt,
      }),
    [domainKey, domainTitle, data, pathStack, sourceLabel, updatedAt],
  );

  const atRoot = pathStack.length === 0;
  const rootSectionCounts = useMemo(() => {
    const map = new Map<string, number>();
    if (!atRoot) return map;
    for (const entry of level.entries) {
      if (entry.kind === "group") {
        map.set(String(entry.segment), entry.childCount);
      }
    }
    return map;
  }, [atRoot, level.entries]);
  const visibleEntries = useMemo(() => {
    if (!atRoot || !coveredRootSegments?.size) return level.entries;
    return level.entries.filter(
      (entry) =>
        !(entry.kind === "group" && coveredRootSegments.has(String(entry.segment))),
    );
  }, [atRoot, coveredRootSegments, level.entries]);
  const pathKey = pathStack.map(String).join("/");
  const list = useLongList(visibleEntries.length, `${domainKey}:${pathKey}`);
  const isEmpty = level.entries.length === 0;

  return (
    <div className="min-w-0 space-y-7 break-words" data-pkm-detail-panel="true" data-pkm-memory-level="true">
      <button
        type="button"
        data-pkm-utility="true"
        onClick={onBack}
        className="-ml-1 inline-flex min-h-11 max-w-full items-center gap-1 text-[15px] font-normal text-muted-foreground transition-colors hover:text-foreground"
      >
        <ChevronLeft className="h-4 w-4 shrink-0" aria-hidden />
        <span className="min-w-0">{level.parentLabel}</span>
      </button>

      <div className="space-y-1">
        {!atRoot ? (
          <p
            data-pkm-helper="true"
            className="text-[13px] font-medium uppercase tracking-wide text-muted-foreground"
            data-pkm-level-breadcrumb="true"
          >
            {level.crumbs.slice(0, -1).join(" › ")}
          </p>
        ) : null}
        <h2 data-pkm-content-title="true" className="text-[26px] font-semibold leading-tight tracking-tight text-foreground">
          {level.title}
        </h2>
      </div>

      {atRoot
        ? renderSharingControls
          ? renderSharingControls({
              sectionCounts: rootSectionCounts,
              onOpenSection: (segment) => onDrill(segment),
            })
          : sharingControls
        : null}

      {sharingImpactError ? (
        <p className="px-1 text-sm text-destructive">{sharingImpactError}</p>
      ) : null}

      {level.notFound ? (
        <SurfaceInset className="space-y-1 p-4 text-sm text-muted-foreground">
          <p className="font-semibold text-foreground">This memory moved</p>
          <p>Go back and open it again.</p>
        </SurfaceInset>
      ) : visibleEntries.length > 0 ? (
        <div className="space-y-2">
          <SettingsGroup separatorInset testId={`memory-level-list-${domainKey}`}>
            {visibleEntries.slice(0, list.count).map((entry) =>
              entry.kind === "group" ? (
                <SettingsRow
                  key={entry.key}
                  title={entry.label}
                  onClick={() => onDrill(entry.segment)}
                  chevron
                  ariaLabel={`Open ${entry.label}`}
                  testId={`memory-group-${entry.key}`}
                  trailing={
                    <span data-pkm-helper="true" className="text-[15px] tabular-nums text-muted-foreground">
                      {entry.childCount}
                    </span>
                  }
                />
              ) : (
                <PkmMemoryRow key={entry.key} card={entry.card} onOpen={onOpenLeaf} />
              ),
            )}
          </SettingsGroup>
          <LongListEnd shown={list.count} hasMore={list.hasMore} onMore={list.showMore} />
        </div>
      ) : isEmpty && loading ? (
        <SurfaceInset role="status" className="flex items-center gap-2 p-4 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />
          <span className="min-w-0">Opening {level.title}</span>
        </SurfaceInset>
      ) : isEmpty && error ? (
        <SurfaceInset className="space-y-1 p-4 text-sm text-muted-foreground">
          <p className="font-semibold text-foreground">This couldn’t be opened</p>
          <p>Go back and try again.</p>
        </SurfaceInset>
      ) : isEmpty ? (
        <SurfaceInset className="p-4 text-sm text-muted-foreground">
          Nothing is saved in {level.title} yet.
        </SurfaceInset>
      ) : null}
    </div>
  );
}
