import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import {
  PkmAccessConnectionDetailPanel,
  PkmDataManagerPanel,
  PkmDomainDetailPanel,
} from "@/components/profile/pkm-data-manager";
import { buildPkmAccessConnections } from "@/lib/profile/pkm-access-connections";
import { buildPkmDomainPresentation } from "@/lib/profile/pkm-profile-presentation";
import type { ConsentCenterEntry } from "@/lib/services/consent-center-service";
import type { PkmSectionPreviewPresentation } from "@/lib/profile/pkm-section-preview";

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    user: { uid: "synthetic-pkm-owner", getIdToken: vi.fn(async () => "synthetic-token") },
  }),
}));

const previewPresentation: PkmSectionPreviewPresentation = {
  title: "Portfolio",
  description: "Holdings, balances, and imported account details.",
  summary: "Snapshot of your saved holdings and balances.",
  stats: [
    { label: "Accounts", value: "2" },
    { label: "Holdings", value: "14" },
  ],
  groups: [
    {
      kind: "fields",
      title: "Saved values",
      fields: [
        { label: "Total value", value: "$412,000" },
        { label: "Cash", value: "$18,000", tone: "muted" },
      ],
    },
  ],
};

describe("PkmDomainDetailPanel", () => {
  it("shows section view actions and removes generic access framing", () => {
    render(
      <PkmDomainDetailPanel
        domain={{
          key: "financial",
          title: "Financial",
          summary:
            "Kai keeps a readable view of your financial details across portfolio, analytics, and documents.",
          highlights: [
            "19 saved details",
            "Organized into Portfolio, Analytics, and Documents",
            "Portfolio imports is the current source",
          ],
          sections: ["Portfolio", "Analytics", "Documents"],
          sourceLabels: ["Portfolio imports"],
          updatedAt: "2026-04-16T03:10:00.000Z",
          detailCount: 19,
          status: "complete",
          statusLabel: "Complete",
          accessEntries: [],
          accessSummary: "No active access",
          accessCount: 0,
          attentionFlags: [],
          permissionCount: 2,
          enabledPermissionCount: 1,
        }}
        permissions={[
          {
            key: "financial:portfolio",
            scopeHandle: "financial.portfolio",
            topLevelScopePath: "portfolio",
            label: "Portfolio",
            description: "Holdings, balances, and imported account details.",
            exposureEnabled: true,
            visibilityPosture: "consent_required",
            defaultProjectionReady: false,
            defaultProjectionUpdatedAt: null,
            stateLabel: "Ask first",
            stateDescription: "One asks you before sharing this section.",
            sensitivityTier: "confidential",
            activeReaderCount: 0,
            requesterLabels: [],
            counterpartSummary: "No one currently has access.",
            includesBroadAccess: false,
          },
        ]}
        upgrade={{
          status: "current",
          label: "Current",
          description: "This domain is ready to manage.",
          canManagePermissions: true,
        }}
        manifestLoading={false}
        manifestError={null}
        pendingPermissionKeys={[]}
        previewOpen={false}
        previewTitle=""
        previewDescription=""
        previewPresentation={null}
        previewLoading={false}
        previewError={null}
        onPreviewOpenChange={vi.fn()}
        onPreviewPermission={vi.fn()}
        onTogglePermission={vi.fn()}
      />,
    );

    expect(
      screen.getByText(
        "Kai keeps a readable view of your financial details across portfolio, analytics, and documents.",
      ),
    ).toBeTruthy();
    expect(screen.getByText("19 items")).toBeTruthy();
    expect(
      screen.getByText("Organized into Portfolio, Analytics, and Documents"),
    ).toBeTruthy();
    expect(screen.getByText("Sharing controls")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "View Portfolio information" }),
    ).toBeTruthy();
    expect(screen.queryByText("What's saved here")).toBeNull();
    expect(screen.queryByText("Current access")).toBeNull();
  });

  it("renders semantic preview content instead of raw saved_data tree markup", () => {
    render(
      <PkmDomainDetailPanel
        domain={{
          key: "financial",
          title: "Financial",
          summary:
            "Kai keeps a readable view of your financial details across portfolio, analytics, and documents.",
          highlights: [],
          sections: ["Portfolio"],
          sourceLabels: ["Portfolio imports"],
          updatedAt: "2026-04-16T03:10:00.000Z",
          detailCount: 19,
          status: "complete",
          statusLabel: "Complete",
          accessEntries: [],
          accessSummary: "No active access",
          accessCount: 0,
          attentionFlags: [],
          permissionCount: 1,
          enabledPermissionCount: 1,
        }}
        permissions={[
          {
            key: "financial:portfolio",
            scopeHandle: "financial.portfolio",
            topLevelScopePath: "portfolio",
            label: "Portfolio",
            description: "Holdings, balances, and imported account details.",
            exposureEnabled: true,
            visibilityPosture: "consent_required",
            defaultProjectionReady: false,
            defaultProjectionUpdatedAt: null,
            stateLabel: "Ask first",
            stateDescription: "One asks you before sharing this section.",
            sensitivityTier: "confidential",
            activeReaderCount: 0,
            requesterLabels: [],
            counterpartSummary: "No one currently has access.",
            includesBroadAccess: false,
          },
        ]}
        upgrade={{
          status: "current",
          label: "Current",
          description: "This domain is ready to manage.",
          canManagePermissions: true,
        }}
        manifestLoading={false}
        manifestError={null}
        pendingPermissionKeys={[]}
        previewOpen
        previewTitle="Portfolio"
        previewDescription="Holdings, balances, and imported account details."
        previewPresentation={previewPresentation}
        previewLoading={false}
        previewError={null}
        onPreviewOpenChange={vi.fn()}
        onPreviewPermission={vi.fn()}
        onTogglePermission={vi.fn()}
      />,
    );

    expect(
      screen.getByText("Snapshot of your saved holdings and balances."),
    ).toBeTruthy();
    expect(screen.getByText("2 accounts")).toBeTruthy();
    expect(screen.getByText("14 holdings")).toBeTruthy();
    expect(screen.getByText("Total value")).toBeTruthy();
    expect(screen.getByText("$412,000")).toBeTruthy();
    expect(screen.queryByText("saved_data")).toBeNull();
    const dialogContent = document.querySelector(
      '[data-slot="dialog-content"]',
    );
    expect(dialogContent?.className).toContain(
      "sm:max-w-[min(42rem,calc(100vw-4rem))]",
    );
    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();
  });
});

describe("PkmDataManagerPanel", () => {
  const baseProps = {
    signedIn: true,
    loading: false,
    needsVaultCreation: false,
    needsUnlock: false,
    summary: null,
    domains: [],
    loadingManifestsByDomain: {},
    manifestErrorsByDomain: {},
    onOpenSharing: vi.fn(),
    onOpenImport: vi.fn(),
    onRefresh: vi.fn(),
    onOpenDomain: vi.fn(),
  };

  it("uses one compact status lane while Memory is cold", () => {
    render(
      <PkmDataManagerPanel
        {...baseProps}
        metadataReady={false}
        sharingReady={false}
      />,
    );

    expect(screen.getByTestId("memory-background-status")).toHaveTextContent(
      "Loading saved details…",
    );
    expect(screen.queryByTestId("memory-saved-details-group")).toBeNull();
    expect(screen.queryByText("Checking sharing status")).toBeNull();
    expect(screen.queryByText("Checking your saved details")).toBeNull();
  });

  it("keeps cached category rows visible while sharing refreshes", () => {
    render(
      <PkmDataManagerPanel
        {...baseProps}
        metadataReady
        sharingReady={false}
        summary={{
          metadataResolved: true,
          sharingResolved: false,
          totalDomains: 1,
          totalAttributes: 19,
          totalSourceCount: 1,
          activeGrantCount: 0,
          sharedDomainCount: 0,
          staleDomainCount: 0,
          missingDomainCount: 0,
          density: "relaxed",
          lastUpdated: "2026-07-19T12:00:00.000Z",
          recentDomainTitles: ["Financial"],
          attentionItems: [],
        }}
        domains={[{
          key: "financial",
          title: "Financial",
          summary: "Saved holdings and account details.",
          highlights: [],
          sections: ["Portfolio"],
          sourceLabels: ["Portfolio import"],
          updatedAt: "2026-07-19T12:00:00.000Z",
          detailCount: 19,
          status: "complete",
          statusLabel: "Complete",
          accessEntries: [],
          accessSummary: "Access status unavailable",
          accessCount: 0,
          attentionFlags: [],
          permissionCount: 0,
          enabledPermissionCount: 0,
        }]}
      />,
    );

    expect(screen.getByTestId("memory-background-status")).toHaveTextContent(
      "Updating sharing controls…",
    );
    expect(screen.getByTestId("memory-category-financial")).toBeTruthy();
  });

  it("uses the canonical settings group and row geometry for Memory categories", () => {
    const onOpenDomain = vi.fn();
    render(
      <PkmDataManagerPanel
        signedIn
        loading={false}
        metadataReady
        sharingReady
        needsVaultCreation={false}
        needsUnlock={false}
        summary={{
          metadataResolved: true,
          sharingResolved: true,
          totalDomains: 1,
          totalAttributes: 19,
          totalSourceCount: 1,
          activeGrantCount: 0,
          sharedDomainCount: 0,
          staleDomainCount: 0,
          missingDomainCount: 0,
          density: "relaxed",
          lastUpdated: "2026-07-19T12:00:00.000Z",
          recentDomainTitles: ["Financial"],
          attentionItems: [],
        }}
        domains={[
          {
            key: "financial",
            title: "Financial",
            summary: "Saved holdings and account details.",
            highlights: [],
            sections: ["Portfolio"],
            sourceLabels: ["Portfolio import"],
            updatedAt: "2026-07-19T12:00:00.000Z",
            detailCount: 19,
            status: "complete",
            statusLabel: "Complete",
            accessEntries: [],
            accessSummary: "Private",
            accessCount: 0,
            attentionFlags: [],
            permissionCount: 0,
            enabledPermissionCount: 0,
          },
        ]}
        loadingManifestsByDomain={{}}
        manifestErrorsByDomain={{}}
        onOpenSharing={vi.fn()}
        onOpenImport={vi.fn()}
        onRefresh={vi.fn()}
        onOpenDomain={onOpenDomain}
      />,
    );

    expect(screen.getByTestId("memory-saved-details-group")).toBeTruthy();
    expect(screen.queryByText("Saved details")).toBeNull();
    expect(
      screen.queryByText(
        "Review what One remembers and choose how it can be shared.",
      ),
    ).toBeNull();
    const row = screen.getByTestId("memory-category-financial");
    expect(row.querySelector('[data-slot="settings-row-icon"]')).toBeTruthy();
    expect(screen.getByText("19 items")).toBeTruthy();
    screen.getByRole("button", { name: /Financial/i }).click();
    expect(onOpenDomain).toHaveBeenCalledWith(
      expect.objectContaining({ key: "financial" }),
    );
  });
});

describe("PkmAccessConnectionDetailPanel", () => {
  it("revokes the exact access shown, not just its kind of information", () => {
    const onRevokeAccess = vi.fn(async () => undefined);
    const domain = buildPkmDomainPresentation({
      domain: {
        key: "food",
        displayName: "Food",
        icon: "utensils",
        color: "#000000",
        attributeCount: 1,
        summary: {},
        lastUpdated: null,
      } as unknown as Parameters<typeof buildPkmDomainPresentation>[0]["domain"],
      activeGrants: [
        {
          id: "grant_alice",
          request_id: "req_alice",
          kind: "active_grant",
          status: "active",
          action: "CONSENT_GRANTED",
          counterpart_type: "person",
          counterpart_id: "alice",
          counterpart_label: "Alice Person",
          scope: "attr.food.*",
        } as ConsentCenterEntry,
      ],
    });
    const [connection] = buildPkmAccessConnections([domain]);
    render(
      <PkmAccessConnectionDetailPanel
        connection={connection!}
        onRevokeAccess={onRevokeAccess}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));

    expect(onRevokeAccess).toHaveBeenCalledWith("attr.food.*", "req_alice");
  });
});
