import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RiaClientWorkspace } from "@/components/ria/ria-client-workspace";
import {
  buildKaiTestClientDetail,
  buildKaiTestClientWorkspace,
  RIA_KAI_SPECIALIZED_BUNDLE_KEY,
  RIA_KAI_SPECIALIZED_TEMPLATE_ID,
} from "@/components/ria/ria-client-test-profile";
import type {
  RiaAccountBranch,
  RiaAvailableScopeMetadata,
} from "@/lib/services/ria-service";

const state = vi.hoisted(() => ({
  detail: null as ReturnType<typeof buildKaiTestClientDetail> | null,
  workspace: null as ReturnType<typeof buildKaiTestClientWorkspace> | null,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@/lib/finance/actions/voice-surface-metadata", () => ({
  usePublishVoiceSurfaceMetadata: () => undefined,
}));
vi.mock("@/components/ria/use-ria-client-workspace-state", () => ({
  useRiaClientWorkspaceState: () => ({
    user: { uid: "advisor-1", getIdToken: vi.fn().mockResolvedValue("tok") },
    userId: "advisor-1",
    denied: false,
    riaCapability: "ready",
    personaLoading: false,
    isTestProfile: false,
    detail: state.detail,
    workspace: state.workspace,
    loading: false,
    detailError: null,
    iamUnavailable: false,
    refreshWorkspace: vi.fn(),
  }),
}));
vi.mock("@/components/ria/ria-page-shell", () => ({
  RiaPageShell: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  RiaCompatibilityState: () => null,
  RiaSurface: ({
    children,
    ...rest
  }: {
    children?: ReactNode;
    className?: string;
    "data-testid"?: string;
  }) => <div {...rest}>{children}</div>,
}));

beforeEach(() => {
  const branches: RiaAccountBranch[] = Array.from({ length: 35 }, (_, index) => ({
    branch_id: `branch-${index + 1}`,
    account_id: `acct-${index + 1}`,
    item_id: `item-${index + 1}`,
    institution_name: "Schwab",
    name: `Account ${String(index + 1).padStart(2, "0")}`,
    official_name: `Official Account ${index + 1}`,
    mask: String(1000 + index),
    type: "investment",
    subtype: "brokerage",
    status: "approved",
    granted_by_bundle_key: RIA_KAI_SPECIALIZED_BUNDLE_KEY,
  }));

  const scopes: RiaAvailableScopeMetadata[] = Array.from({ length: 35 }, (_, index) => ({
    scope: `attr.financial.scope_${index + 1}.*`,
    label: `Scope ${String(index + 1).padStart(2, "0")}`,
    description: `Description for scope ${index + 1}`,
    kind: "kai_specialized",
    summary_only: false,
    available: true,
    domain_key: "financial",
    bundle_key: RIA_KAI_SPECIALIZED_BUNDLE_KEY,
    presentations: ["kai", "explorer"],
    requires_account_selection: true,
  }));

  const detail = buildKaiTestClientDetail("client-1");
  detail.account_branches = branches;
  detail.granted_scopes = scopes.slice(0, 25).map((scope) => ({
    scope: scope.scope,
    label: scope.label,
    issued_at: "2026-04-06T18:30:00.000Z",
    expires_at: null,
  })) as typeof detail.granted_scopes;
  detail.available_scope_metadata = scopes;
  detail.requestable_scope_templates = [
    {
      template_id: RIA_KAI_SPECIALIZED_TEMPLATE_ID,
      template_name: "Portfolio + data",
      requires_account_selection: true,
      scopes: scopes.map((scope) => ({
        scope: scope.scope,
        label: scope.label,
        description: scope.description,
      })),
    } as (typeof detail.requestable_scope_templates)[number],
  ];

  const workspace = buildKaiTestClientWorkspace("client-1");
  workspace.account_branches = branches;
  workspace.available_domains = Array.from({ length: 35 }, (_, index) => `domain_${index + 1}`);

  state.detail = detail;
  state.workspace = workspace;
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("RiaClientWorkspace long-list pagination", () => {
  it("pages Overview accounts 20 rows at a time through LongListEnd", () => {
    render(<RiaClientWorkspace clientId="client-1" initialTab="overview" />);

    expect(screen.getAllByText(/^Account \d+ ••\d+$/)).toHaveLength(20);
    expect(screen.getByTestId("long-list-end")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(screen.getAllByText(/^Account \d+ ••\d+$/)).toHaveLength(35);
    expect(screen.queryByTestId("long-list-end")).toBeNull();
  });

  it("pages Sharing granted scopes, requestable scopes, and selectable accounts 20 at a time", () => {
    render(<RiaClientWorkspace clientId="client-1" initialTab="access" />);

    const currentSharing = screen.getByTestId("ria-client-workspace-access");
    // 25 granted scopes + 35 accounts = 60 rows total; first page shows 20 granted scopes.
    expect(within(currentSharing).getAllByText(/^Scope \d+$/)).toHaveLength(20);
    fireEvent.click(within(currentSharing).getByRole("button", { name: "Show more" }));
    expect(within(currentSharing).getAllByText(/^Scope \d+$/)).toHaveLength(25);
    expect(within(currentSharing).getAllByText(/^Account \d+ ••\d+$/)).toHaveLength(15);

    // Requestable scopes checkboxes start at 20 and load all 35 on Show more.
    expect(screen.getAllByText(/^Description for scope \d+$/)).toHaveLength(20);
    // Choose accounts checkboxes start at 20.
    expect(screen.getAllByRole("checkbox")).toHaveLength(40);
  });
});
