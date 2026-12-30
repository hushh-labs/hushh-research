"use client";

import { useCallback } from "react";
import { useRouter, useSearchParams } from "next/navigation";

import { NativeTestBeacon } from "@/components/app-ui/native-test-beacon";
import { SWIPE_PANEL_GAP, SwipeViews } from "@hushh/morphy/ui/swipe-views";
import { DeveloperDocsHub } from "@/components/developers/developer-docs-hub";
import { BlogIndex } from "@/components/research/blog-index";
import { ResearchLanding } from "@/components/research/research-landing";
import {
  buildPublicKnowledgeRoute,
  resolveRegisteredTopShellTabValue,
  TOP_SHELL_TAB_REGISTRY,
  type PublicKnowledgeTab,
} from "@/lib/navigation/top-shell-tabs";
import { ROUTES } from "@/lib/navigation/routes";
import { beginRouteTransition } from "@hushh/morphy/ui/hooks/use-route-transition";

/**
 * The public knowledge pages share the same route-backed swipe contract as
 * Finance and Location. Standalone paths redirect here so a swipe, a top-tab
 * click, and a bookmark always converge on one URL shape.
 */
export function PublicKnowledgeWorkspace() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const definition = TOP_SHELL_TAB_REGISTRY.public;
  const activeTab = resolveRegisteredTopShellTabValue(
    definition,
    searchParams.get("tab"),
  ) as PublicKnowledgeTab;

  const setActiveTab = useCallback(
    (next: PublicKnowledgeTab) => {
      if (next === activeTab) return;
      const href = buildPublicKnowledgeRoute(next);
      beginRouteTransition(
        href,
        () => router.replace(href, { scroll: false }),
        "tap",
        "contextual",
      );
    },
    [activeTab, router],
  );

  return (
    <>
      <NativeTestBeacon
        routeId={ROUTES.WELCOME}
        marker="native-route-welcome"
        authState="public"
        dataState="loaded"
      />
      <SwipeViews
        panelGap={SWIPE_PANEL_GAP}
        heightMode="active" viewportMinHeight="0px"
        className="[--muted-foreground:color-mix(in_srgb,var(--foreground)_76%,transparent)] [--ios-account-secondary-label:var(--muted-foreground)] [&_[data-slot=developer-code-editor]]:rounded-[max(6px,calc(var(--app-card-radius-compact)-var(--surface-inset-p)))]"
        tabSetId={definition.id}
        activeValue={activeTab}
        options={definition.tabs}
        onSelectionChange={(value) => setActiveTab(value as PublicKnowledgeTab)}
      >
        <ResearchLanding />
        <BlogIndex />
        <DeveloperDocsHub />
      </SwipeViews>
    </>
  );
}
