"use client";

import type { ReactNode } from "react";
import { TopBarRouteExtension } from "@/components/app-ui/top-bar-route-extension";
import { TopShellTabs } from "@/components/app-ui/top-shell-tabs";
import { SwipeViews } from "@hushh/morphy/ui/swipe-views";
import { ROUTES } from "@/lib/navigation/routes";

import styles from "./mail-workspace.module.css";

/**
 * Overview, Follow-ups and Receipts are the three Mail tabs. `kyc` is not one of
 * them: it names the KYC request-and-review screen, which is its own route and
 * is never offered here.
 */
export type GmailWorkspace = "overview" | "followups" | "receipts" | "kyc";
export type GmailWorkspaceTab = Exclude<GmailWorkspace, "kyc">;

const OPTIONS = [
  { value: "overview", label: "Overview", href: ROUTES.GMAIL },
  { value: "followups", label: "Follow-ups", href: ROUTES.GMAIL },
  { value: "receipts", label: "Receipts", href: ROUTES.GMAIL },
] as const;
const TAB_SET_ID = "gmail-workspace";

/** The Mail tab a value selects; `kyc` is not a tab, so it falls back to Overview. */
export function gmailWorkspaceTab(workspace: GmailWorkspace): GmailWorkspaceTab {
  return workspace === "kyc" ? "overview" : workspace;
}

export function GmailWorkspaceNavigation({
  value,
  onValueChange,
}: {
  value: GmailWorkspace;
  onValueChange: (workspace: GmailWorkspace) => void;
}) {
  return (
    <TopBarRouteExtension width="agent">
      <div className={styles.navigation} data-top-chrome-collapse-consumer="">
        <TopShellTabs
          ariaLabel="Gmail workspace"
          tabSet={{
            id: TAB_SET_ID,
            label: "Gmail workspace",
            queryParam: null,
            activeValue: gmailWorkspaceTab(value),
            tabs: OPTIONS,
          }}
          onValueChange={(next) => onValueChange(next as GmailWorkspace)}
        />
      </div>
    </TopBarRouteExtension>
  );
}

/**
 * The tabs change only when a tab is tapped, as in Calendar. A finger or mouse dragged sideways across a pane never
 * turns the page: selecting text to copy it used to slide the whole screen to the next tab, and a row that is held and
 * moved to keep or remove it needs that sideways drag for itself. Retained inactive panes are inert and cannot publish
 * voice actions.
 */
export function GmailWorkspacePanels({
  value,
  onValueChange,
  panels,
}: {
  value: GmailWorkspace;
  onValueChange: (workspace: GmailWorkspace) => void;
  panels: Record<GmailWorkspaceTab, ReactNode>;
}) {
  return (
    <SwipeViews
      disabled
      instantSelection
      options={OPTIONS}
      tabSetId={TAB_SET_ID}
      activeValue={gmailWorkspaceTab(value)}
      onSelectionChange={(next) => onValueChange(next as GmailWorkspace)}
      panelInset="none"
      viewportMinHeight="fill"
      heightMode="active"
      className={styles.workspacePanels}
    >
      {OPTIONS.map((option) => (
        // Tabs sit side by side in the pager. Each one is cut off at its own edge, so the soft shadow of a
        // card that reaches the edge never shows as a grey strip inside the tab next to it.
        <div key={option.value} className={`space-y-4 overflow-x-clip ${styles.workspacePanel}`}>
          {panels[option.value]}
        </div>
      ))}
    </SwipeViews>
  );
}
