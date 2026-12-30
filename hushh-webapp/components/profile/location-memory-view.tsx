"use client";

import { useMemo, useState } from "react";
import { Input } from "@/components/ui/input";
import { LongListEnd, useLongList } from "@/components/app-ui/long-list";
import { SearchClearButton } from "@/components/app-ui/search-clear-button";
import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import { SurfaceInset } from "@/components/app-ui/surfaces";
import { Button } from "@hushh/morphy/ui/morphy";
import type { LocationMemoryField, LocationMemoryPresentation } from "@/lib/profile/location-memory-presentation";

export function LocationMemoryView({ presentation, loading, error, onRetry, onOpen, search }: {
  presentation: LocationMemoryPresentation;
  loading: boolean;
  error: boolean;
  onRetry: () => void;
  onOpen: (field: LocationMemoryField) => void;
  search?: { query: string; setQuery: (value: string) => void };
}) {
  const [localQuery, setLocalQuery] = useState("");
  const query = search?.query ?? localQuery;
  const setQuery = search?.setQuery ?? setLocalQuery;
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const sections = useMemo(
    () =>
      presentation.sections.filter(
        (section) =>
          !normalizedQuery ||
          `${section.title} ${section.fields.map((field) => `${field.label} ${field.value}`).join(" ")}`
            .toLocaleLowerCase()
            .includes(normalizedQuery),
      ),
    [presentation.sections, normalizedQuery],
  );
  const totalFields = useMemo(
    () => sections.reduce((sum, section) => sum + section.fields.length, 0),
    [sections],
  );
  const list = useLongList(totalFields, normalizedQuery);
  const visibleSections = useMemo(() => {
    let remaining = list.count;
    const result: Array<{ section: (typeof sections)[number]; fields: LocationMemoryField[] }> = [];
    for (const section of sections) {
      if (remaining <= 0) break;
      const fields = section.fields.slice(0, remaining);
      if (fields.length > 0) {
        result.push({ section, fields });
        remaining -= fields.length;
      }
    }
    return result;
  }, [sections, list.count]);
  return (
    <div className="space-y-5 pb-28" data-pkm-location-view="true" data-pkm-detail-panel="true">
      <div className="relative">
        <Input type="search" aria-label="Search Location memory" placeholder="Search Location memory" value={query} onChange={(event) => setQuery(event.target.value)} className="h-11 pr-11" autoComplete="off" />
        <SearchClearButton visible={query.length > 0} label="Clear Location memory search" onClear={() => setQuery("")} />
      </div>
      {loading ? <SurfaceInset className="p-4 text-sm text-muted-foreground" role="status">Opening Location memory…</SurfaceInset>
        : error ? <SurfaceInset className="space-y-3 p-4"><p>Location memory couldn’t be opened.</p><Button variant="none" effect="fade" size="compact" data-pkm-action="compact" onClick={onRetry}>Try again</Button></SurfaceInset>
        : sections.length === 0 ? <p className="px-1 text-sm text-muted-foreground">{normalizedQuery ? "No location details match your search." : "No location details saved yet."}</p>
        : (
          <>
            {visibleSections.map(({ section, fields }) => (
              <SettingsGroup key={section.key} title={section.title} separatorInset testId={`location-memory-${section.key}`}>
                {fields.map((field) => <SettingsRow
                  key={JSON.stringify(field.card.pathSegments)}
                  title={field.label}
                  description={field.value}
                  onClick={field.selector ? () => onOpen(field) : undefined}
                  ariaLabel={field.selector ? `${section.title}: ${field.label}, ${field.value}. Open options` : undefined}
                  chevron={Boolean(field.selector)}
                />)}
              </SettingsGroup>
            ))}
            <LongListEnd shown={list.count} hasMore={list.hasMore} onMore={list.showMore} />
          </>
        )}
      {presentation.incomplete ? <p className="px-1 text-sm text-muted-foreground">Some details couldn’t be displayed. Your saved memory is unchanged.</p> : null}
    </div>
  );
}
