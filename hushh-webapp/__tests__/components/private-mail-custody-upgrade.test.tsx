import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  accounts: vi.fn(),
  statuses: vi.fn(),
}));

vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ userId: "owner-1" }) }));
vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({ vaultKey: "vault-key", vaultOwnerToken: "vault-token" }),
}));
vi.mock("@/lib/vault/session-epoch", () => ({
  snapshotVaultSessionEpoch: () => 1,
  isVaultSessionEpochCurrent: () => true,
}));
vi.mock("@/lib/auth/session-owner", () => ({
  snapshotValidatedAuthSessionOwner: () => ({ userId: "owner-1", generation: 1 }),
  isValidatedAuthSessionOwnerCurrent: () => true,
}));
vi.mock("@/lib/cache/connector-status-cache", () => ({
  fetchPrivateGoogleConnectorStatuses: (...args: unknown[]) => mocks.statuses(...args),
  peekPrivateGoogleConnectorStatuses: () => undefined,
}));
vi.mock("@/lib/services/private-google-connections", async (original) => ({
  ...(await original<typeof import("@/lib/services/private-google-connections")>()),
  privateGoogleAccounts: (...args: unknown[]) => mocks.accounts(...args),
}));
vi.mock("@/lib/services/pod-background-config", async (original) => ({
  ...(await original<typeof import("@/lib/services/pod-background-config")>()),
  readPodBackgroundConfig: vi.fn(async () => ({
    backgroundPrepEnabled: false,
    sessionOnlyLockdown: false,
    connectors: { gmail: false, calendar: false, drive: false, contacts: false },
  })),
}));
vi.mock("@/lib/one/google-native-connect", async (original) => ({
  ...(await original<typeof import("@/lib/one/google-native-connect")>()),
  connectGoogleConnector: (...args: unknown[]) => mocks.connect(...args),
}));
vi.mock("@/components/connections/private-plaid-connector-group", () => ({
  usePrivatePlaidConnectorModel: () => ({
    connected: false,
    statusLabel: "Not connected",
    detailPresentation: null,
  }),
  PrivatePlaidConnectorGroup: () => null,
  PrivatePlaidConnectorDetail: () => null,
}));
vi.mock("@/components/agent/stripe-connector-readiness", () => ({
  STRIPE_CONNECTION_STATUS: { unchecked: "Not connected" },
  useStripeConnectorReadiness: () => ({
    checking: false,
    status: "unchecked",
    busy: false,
    connect: vi.fn(),
    check: vi.fn(),
  }),
  StripeConnectorReadiness: () => null,
}));
vi.mock("@/components/agent/custom-connectors-settings", () => ({
  CustomConnectorsSettings: ({
    render: renderProp,
  }: {
    render: (model: null, body: null) => React.ReactNode;
  }) => <>{renderProp(null, null)}</>,
}));

import { PrivateMailState } from "@/components/gmail/private-mail-state";
import { PrivateOwnerConnectorsPanel } from "@/components/connections/private-owner-connectors-panel";
import { PrivateGoogleConnectorsPanel } from "@/components/connections/private-google-connectors-panel";
import type { ConnectorsPanelPresentation } from "@/components/agent/connectors-panel";

afterEach(cleanup);

describe("PrivateMailState custody upgrade", () => {
  it("renders a Reconnect CTA for a hub-bridged mailbox with and without email", () => {
    const onReconnect = vi.fn();
    const onAdd = vi.fn();
    const onRetry = vi.fn();
    const { rerender } = render(
      <PrivateMailState
        onShowAll={() => {}}
        cause="upgrade"
        email="owner@example.test"
        onReconnect={onReconnect}
        onAdd={onAdd}
        onRetry={onRetry}
      />,
    );
    const state = screen.getByTestId("private-mail-state");
    expect(state).toHaveAttribute("data-cause", "upgrade");
    expect(state).toHaveAttribute("role", "alert");
    expect(
      screen.getByText("Reconnect owner@example.test to move your mailbox onto your private agent."),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    expect(onReconnect).toHaveBeenCalledOnce();
    expect(onRetry).not.toHaveBeenCalled();

    rerender(
      <PrivateMailState
        onShowAll={() => {}}
        cause="upgrade"
        email={null}
        onReconnect={onReconnect}
        onAdd={onAdd}
        onRetry={onRetry}
      />,
    );
    expect(
      screen.getByText("Reconnect Gmail to move your mailbox onto your private agent."),
    ).toBeInTheDocument();
  });
});

describe("hub-bridged Google connector upgrade path", () => {
  const hubGmailAccount = {
    accountId: "a".repeat(32),
    connectorId: "gmail" as const,
    credentialId: null,
    custody: "hub" as const,
    email: "legacy@example.test",
    provider: "google" as const,
    status: "connected" as const,
    isDefault: true,
    accessLevel: "manage" as const,
    capabilities: { read: true, manage: true },
  };

  beforeEach(() => {
    mocks.connect.mockReset().mockResolvedValue({ ok: true, status: "connected" });
    mocks.statuses.mockReset().mockResolvedValue({
      statuses: { gmail: "connected", calendar: "absent", drive: "absent", contacts: "absent" },
      readable: { gmail: true, calendar: false, drive: false, contacts: false },
      managed: { gmail: true, calendar: false, drive: false, contacts: false },
    });
    mocks.accounts.mockReset().mockImplementation(async (connector: string) =>
      connector === "gmail" ? [hubGmailAccount] : [],
    );
  });

  it("renders a Reconnect button in PrivateOwnerConnectorsPanel (web + native presentation) and triggers custody upgrade", async () => {
    let presentation: ConnectorsPanelPresentation | undefined;
    render(
      <PrivateOwnerConnectorsPanel
        open
        surface="profile"
        activeConnector="gmail"
        onBack={vi.fn()}
        render={(model) => {
          presentation = model;
          return model.webBody;
        }}
      />,
    );

    const row = await screen.findByTestId(`private-gmail-account-${hubGmailAccount.accountId}`);
    expect(
      within(row).getByText("Hosted connection · reconnect to move to your private agent"),
    ).toBeInTheDocument();

    const reconnectButton = within(row).getByRole("button", { name: "Reconnect" });
    expect(reconnectButton).toBeEnabled();

    expect(presentation?.detail?.kind).toBe("private-google");
    if (presentation?.detail?.kind === "private-google") {
      expect(presentation.detail.accounts[0]?.primaryAction?.label).toBe("Reconnect");
    }

    fireEvent.click(reconnectButton);
    await waitFor(() => expect(mocks.connect).toHaveBeenCalledOnce());
    expect(mocks.connect).toHaveBeenCalledWith(
      "gmail",
      expect.objectContaining({
        upgradeCustody: true,
        vaultOwnerCapability: "vault-token",
      }),
    );
  });

  it.each([
    ["needs_reauth", "Reconnect needed", "Reconnect"],
    ["absent", "Not connected", "Connect"],
  ])("names the button after the state when Google Calendar is %s", async (calendar, status, action) => {
    mocks.statuses.mockResolvedValue({
      statuses: { gmail: "absent", calendar, drive: "absent", contacts: "absent" },
      readable: { gmail: false, calendar: false, drive: false, contacts: false },
      managed: { gmail: false, calendar: false, drive: false, contacts: false },
    });
    let presentation: ConnectorsPanelPresentation | undefined;
    render(
      <PrivateOwnerConnectorsPanel
        open
        surface="profile"
        activeConnector="calendar"
        onBack={vi.fn()}
        render={(model) => {
          presentation = model;
          return model.webBody;
        }}
      />,
    );

    expect(await screen.findByText(status)).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: action })).toBeEnabled();
    expect(screen.queryByRole("button", { name: action === "Connect" ? "Reconnect" : "Connect" })).toBeNull();
    const detail = presentation?.detail;
    expect(detail?.kind === "private-google" ? detail.actions.map((item) => item.label) : []).toContain(action);
  });

  it("offers Reconnect in PrivateGoogleConnectorsPanel flat view for a hub-bridged Gmail grant", async () => {
    mocks.statuses.mockResolvedValue({
      statuses: { gmail: "connected", calendar: "absent", drive: "absent", contacts: "absent" },
      readable: { gmail: true, calendar: false, drive: false, contacts: false },
      managed: { gmail: true, calendar: false, drive: false, contacts: false },
    });
    render(
      <PrivateGoogleConnectorsPanel
        open
        surface="drawer"
        onBack={vi.fn()}
      />,
    );

    // Wait for initial status check; note flat list loads accounts on change/detail,
    // so simulate grant refresh event or verify detail view has Reconnect.
    window.dispatchEvent(new CustomEvent("one:private-google-connector-changed", { detail: { connector: "gmail", reason: "changed" } }));
    const gmailRow = await screen.findByTestId("private-connector-row-gmail");
    const reconnectButton = await within(gmailRow).findByRole("button", { name: "Reconnect" });
    fireEvent.click(reconnectButton);
    await waitFor(() => expect(mocks.connect).toHaveBeenCalledOnce());
    expect(mocks.connect).toHaveBeenCalledWith(
      "gmail",
      expect.objectContaining({ upgradeCustody: true }),
    );
  });
});

it("offers every mailbox when the chosen one is gone", () => {
  const all = vi.fn();
  render(<PrivateMailState cause="choose" onReconnect={() => {}} onAdd={() => {}} onRetry={() => {}} onShowAll={all} />);
  fireEvent.click(screen.getByRole("button", { name: "Show all mailboxes" }));
  expect(all).toHaveBeenCalledOnce();
});

it("offers the other mailboxes beside signing in again, when there are any", () => {
  const all = vi.fn(), again = vi.fn();
  const expired = (onShowAll?: () => void) => <PrivateMailState cause="expired" email="owner@example.test" onReconnect={again} onAdd={() => {}} onRetry={() => {}} onShowAll={onShowAll} />;
  const { rerender } = render(expired(all));
  fireEvent.click(screen.getByRole("button", { name: "Show all mailboxes" }));
  expect(all).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
  expect(again).toHaveBeenCalledOnce();
  rerender(expired());
  expect(screen.queryByRole("button", { name: "Show all mailboxes" })).toBeNull();
});
