import type { CSSProperties } from "react";
import { createRoot } from "react-dom/client";

import { AgentDockProvider } from "@/components/agent/agent-dock";
import { LocationCommandProvider } from "@/components/agent/location-command-provider";
import { AppBottomShell } from "@/components/app-ui/app-bottom-shell";
import {
  AppPageContentRegion,
  AppPageShell,
  type AppPageShellWidth,
} from "@/components/app-ui/app-page-shell";
import {
  resolveSignedInShellContentOffset,
  resolveTopShellGeometryStyle,
} from "@/components/app-ui/signed-in-shell-content-offset";
import { AppTopShell } from "@/components/app-ui/top-app-bar";
import { resolveTopShellRouteProfile } from "@/components/app-ui/top-shell-metrics";
import { resolveAppRouteLayout } from "@/lib/navigation/app-route-layout";

/**
 * The production header, page column and bottom dock of one route, mounted the
 * way `app/providers.tsx` does. `<html data-path data-page-width>` picks the
 * route and the width its page gives `AppPageShell`.
 */
const { path = "/one", pageWidth = "agent" } = document.documentElement.dataset;
const style = {
  ...resolveSignedInShellContentOffset({ shellVisible: true, routeLayoutMode: "standard" }).style,
  ...resolveTopShellGeometryStyle({ hasTabs: false }),
} as CSSProperties;

createRoot(document.getElementById("root")!).render(
  <LocationCommandProvider>
    <AgentDockProvider>
      <div
        data-app-shell-root="true"
        data-app-inline-container data-app-inline-measure={resolveAppRouteLayout(path, "web").inlineMeasure}
        style={style}
      >
        <div
          data-app-scroll-root="true"
          data-app-scroll-mode="standard"
          className="fixed inset-0 overflow-y-auto"
        >
          <div data-app-shell-top-spacer="true" aria-hidden="true" />
          <div data-app-shell-content="true">
            <AppPageShell width={pageWidth as AppPageShellWidth}>
              <AppPageContentRegion>
                <div className="h-[180vh] bg-[color:var(--app-card-surface-default-solid)]">Workspace content</div>
              </AppPageContentRegion>
            </AppPageShell>
          </div>
        </div>
        <AppBottomShell model={{ navigationHidden: false, agentBarHidden: false, includeComposerHeight: false }} />
        <AppTopShell model={resolveTopShellRouteProfile(path).model} />
      </div>
    </AgentDockProvider>
  </LocationCommandProvider>,
);
