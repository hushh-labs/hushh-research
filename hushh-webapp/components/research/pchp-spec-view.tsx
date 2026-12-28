"use client";

import { useMemo, useState } from "react";
import { Button } from "@hushh/morphy/ui/button";
import {
  AppPageShell,
  AppPageHeaderRegion,
  AppPageContentRegion,
} from "@/components/app-ui/app-page-shell";
import { scrollAppToTop } from "@/lib/navigation/use-scroll-reset";
import { PageHeader } from "@/components/app-ui/page-sections";
import { SectionToc, type SectionTocEntry } from "@/components/app-ui/section-toc";
import { ProseMarkdown } from "@/components/research/prose-markdown";
import { PCHP_SPEC_SECTIONS, PCHP_SPEC_META } from "@/lib/research/pchp-spec";

export function PchpSpecView() {
  const [activeId, setActiveId] = useState(
    PCHP_SPEC_SECTIONS[0]?.id ?? "overview"
  );
  const [tocOpen, setTocOpen] = useState(false);
  const activeIndex = Math.max(
    0,
    PCHP_SPEC_SECTIONS.findIndex((s) => s.id === activeId)
  );
  const active = PCHP_SPEC_SECTIONS[activeIndex] ?? PCHP_SPEC_SECTIONS[0];

  const tocEntries = useMemo<SectionTocEntry[]>(
    () =>
      PCHP_SPEC_SECTIONS.map((section) => ({
        id: section.id,
        label: section.label,
        summary: section.summary,
      })),
    []
  );

  const handleSelectSection = (sectionId: string) => {
    setActiveId(sectionId);
    if (typeof window !== "undefined") {
      const reduced = window.matchMedia(
        "(prefers-reduced-motion: reduce)"
      ).matches;
      scrollAppToTop(reduced ? "instant" : "smooth");
    }
  };

  if (!active) return null;

  // Below md the fixed Contents button floats above the safe area and dock.
  // Leave the last pager row fully tappable at the bottom of the article.
  return (
    <AppPageShell
      width="standard"
      data-profile-type-scale="page"
      className="pt-0 max-md:[--app-page-content-bottom-gap:calc(max(var(--app-safe-area-bottom-effective),0.75rem)+4rem)] md:pb-10"
    >
      <AppPageHeaderRegion>
        <PageHeader
          eyebrow={`PCHP · ${PCHP_SPEC_META.version}`}
          title="Personal Consent Handshake Protocol"
          description={`${PCHP_SPEC_META.status} · updated ${PCHP_SPEC_META.updated} · CC0 + Apache-2.0`}
          descriptionFullWidth
          accent="research"
        />
      </AppPageHeaderRegion>

      <AppPageContentRegion className="mt-5">
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[15rem_minmax(0,1fr)] xl:grid-cols-[17rem_minmax(0,1fr)]">
          <SectionToc
            entries={tocEntries}
            onSelectSection={handleSelectSection}
            railTitle="Contents"
            railDescription="Jump to any part of the spec."
            fabLabel="Contents"
            drawerTitle="Jump to a section"
            drawerDescription="Move through the spec without scrolling."
            mobileOpen={tocOpen}
            onMobileOpenChange={setTocOpen}
          />

          {/* Section body */}
          <article className="min-w-0">
            <div className="mb-5 border-b border-[color:var(--app-separator)] pb-4">
              <p className="text-one-caption font-semibold uppercase tracking-[0.16em] text-foreground/75">
                {active.eyebrow}
              </p>
              <h2 className="mt-1.5 text-one-heading font-semibold text-foreground">
                {active.label}
              </h2>
              <p className="mt-2 text-one-body text-foreground/75">
                {active.summary}
              </p>
            </div>
            <ProseMarkdown>{active.body}</ProseMarkdown>

            <div className="mt-10 grid grid-cols-2 gap-2 border-t border-[color:var(--app-separator)] pt-5">
              <PagerButton
                sections={PCHP_SPEC_SECTIONS}
                activeId={activeId}
                direction="prev"
                onSelect={handleSelectSection}
              />
              <PagerButton
                sections={PCHP_SPEC_SECTIONS}
                activeId={activeId}
                direction="next"
                onSelect={handleSelectSection}
              />
            </div>
          </article>
        </div>
      </AppPageContentRegion>
    </AppPageShell>
  );
}

function PagerButton({
  sections,
  activeId,
  direction,
  onSelect,
}: {
  sections: typeof PCHP_SPEC_SECTIONS;
  activeId: string;
  direction: "prev" | "next";
  onSelect: (id: string) => void;
}) {
  const index = sections.findIndex((s) => s.id === activeId);
  const target =
    direction === "prev" ? sections[index - 1] : sections[index + 1];
  if (!target) return <span />;
  return (
    <Button
      type="button"
      variant="plain"
      onClick={() => onSelect(target.id)}
      className="h-auto min-h-11 min-w-0 rounded-xl px-3 py-2"
    >
      <span className="flex min-w-0 flex-col gap-0.5 whitespace-normal [overflow-wrap:anywhere]">
        <span className="text-one-caption uppercase tracking-[0.12em] text-foreground/75">
          {direction === "prev" ? "Previous" : "Next"}
        </span>
        <span className="text-one-label font-medium text-foreground">
          {target.label}
        </span>
      </span>
    </Button>
  );
}
