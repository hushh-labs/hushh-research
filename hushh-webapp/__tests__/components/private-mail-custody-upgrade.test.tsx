import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  accounts: vi.fn(),
  statuses: vi.fn(),
  probe: vi.fn(),
  authCurrent: true,
  vaultCurrent: true,
}));

vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ userId: "owner-1" }) }));
vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({ vaultKey: "vault-key", vaultOwnerToken: "vault-token" }),
}));
vi.mock("@/lib/vault/session-epoch", () => ({
  snapshotVaultSessionEpoch: () => 1,
  snapshotVaultUnlockGeneration: () => 1,
  isVaultSessionEpochCurrent: () => mocks.vaultCurrent,
  subscribeVaultSessionEpoch: () => () => {},
}));
vi.mock("@/lib/auth/session-owner", () => ({
  snapshotValidatedAuthSessionOwner: () => ({ userId: "owner-1", generation: 1 }),
  isValidatedAuthSessionOwnerCurrent: () => mocks.authCurrent,
}));
vi.mock("@/lib/cache/connector-status-cache", () => ({
  fetchPrivateGoogleConnectorStatuses: (...args: unknown[]) => mocks.statuses(...args),
  peekPrivateGoogleConnectorStatuses: () => undefined,
}));
vi.mock("@/lib/services/private-google-connections", async (original) => ({
  ...(await original<typeof import("@/lib/services/private-google-connections")>()),
  privateGoogleAccounts: (...args: unknown[]) => mocks.accounts(...args),
  privateGoogleStatus: (...args: unknown[]) => mocks.probe(...args),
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

import { PRIVATE_GOOGLE_CONNECTOR_CHANGED, PRIVATE_MAIL_GRANTS_CHANGED } from "@/lib/services/private-google-connections";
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
    mocks.authCurrent = true;
    mocks.vaultCurrent = true;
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

  it("keeps both a targeted retry and Disconnect for a saved private login", async () => {
    const { recordGoogleReceipt } = await import("@/lib/connections/google-access-receipt");
    const saved = { ...hubGmailAccount, custody: "pod", credentialId: "11111111-1111-4111-8111-111111111111" };
    mocks.accounts.mockImplementation(async (connector: string) => connector === "gmail" ? [saved] : []);
    recordGoogleReceipt("owner-1", "gmail", { ok: true, status: "connected", legacyCleanup: "unconfirmed" });
    try {
      let presentation: ConnectorsPanelPresentation | undefined;
      render(<PrivateOwnerConnectorsPanel open surface="profile" activeConnector="gmail" onBack={vi.fn()}
        render={model => { presentation = model; return model.webBody; }} />);
      const retry = await screen.findByRole("button", { name: "Reconnect" });
      expect(screen.getByRole("button", { name: "Disconnect legacy@example.test" })).toBeEnabled();
      expect(presentation?.detail?.kind).toBe("private-google");
      if (presentation?.detail?.kind === "private-google") {
        expect(presentation.detail.accounts[0]?.primaryAction?.label).toBe("Disconnect");
        expect(presentation.detail.actions.some(item => item.label === "Reconnect")).toBe(true);
      }
      await act(async () => { fireEvent.click(retry); });
      expect(mocks.connect).toHaveBeenCalledExactlyOnceWith("gmail", expect.objectContaining({
        mailAccount: { mode: "reconnect", accountId: saved.accountId, credentialId: saved.credentialId },
      }));
    } finally {
      recordGoogleReceipt("owner-1", "gmail", { ok: true, status: "connected", accountId: saved.accountId });
    }
  });

  it("recovers a cold Gmail detail read retired by a late chat save without publishing sign-in", async () => {
    const cache = await vi.importActual<typeof import("@/lib/cache/connector-status-cache")>(
      "@/lib/cache/connector-status-cache",
    );
    cache.purgePrivateGoogleConnectorStatuses();
    mocks.statuses.mockImplementation(cache.fetchPrivateGoogleConnectorStatuses);
    let finish!: () => void;
    const old = new Promise<void>((resolve) => { finish = resolve; });
    let gmailReads = 0;
    mocks.probe.mockReset().mockImplementation(async (connector: string) => {
      if (connector === "gmail" && ++gmailReads === 1) await old;
      const linked = connector === "gmail" && gmailReads === 2;
      return {
        connectorId: connector,
        status: linked ? "connected" : "absent",
        capabilities: { read: linked, manage: linked },
      };
    });
    const changed = vi.fn();
    window.addEventListener(PRIVATE_GOOGLE_CONNECTOR_CHANGED, changed);
    window.addEventListener(PRIVATE_MAIL_GRANTS_CHANGED, changed);
    try {
      expect(cache.peekPrivateGoogleConnectorStatuses("owner-1", 1)).toBeNull();
      render(<PrivateOwnerConnectorsPanel open surface="profile" activeConnector="gmail" onBack={vi.fn()} />);
      expect(screen.getByText("Checking connection")).toBeInTheDocument();
      expect(gmailReads).toBe(1);
      // The old chat saved after this detail mounted. Its result must never resume either chat.
      cache.invalidatePrivateGoogleConnectorStatus("owner-1", 1, "gmail");
      await act(async () => { finish(); });
      expect(await screen.findByTestId("private-gmail-account-" + hubGmailAccount.accountId)).toBeInTheDocument();
      expect(screen.queryByText("Checking connection")).toBeNull();
      expect(gmailReads).toBe(2);
      expect(mocks.probe.mock.calls.filter(([id]) => id !== "gmail")).toHaveLength(3);
      expect(mocks.accounts).toHaveBeenCalledOnce();
      expect(mocks.connect).not.toHaveBeenCalled();
      expect(changed).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(PRIVATE_GOOGLE_CONNECTOR_CHANGED, changed);
      window.removeEventListener(PRIVATE_MAIL_GRANTS_CHANGED, changed);
      cache.purgePrivateGoogleConnectorStatuses();
    }
  });

  it("settles repeated invalidations without retrying forever or offering stale actions", async () => {
    mocks.statuses.mockResolvedValue(null);
    render(<PrivateOwnerConnectorsPanel open surface="profile" activeConnector="gmail" onBack={vi.fn()} />);
    expect(await screen.findByText("Your agent could not verify this connection")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh connection" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: /^(Connect|Reconnect|Disconnect)$/ })).toBeNull();
    expect(mocks.statuses.mock.calls.filter(([, , options]) => options.connector === "gmail")).toHaveLength(2);
    expect(mocks.accounts).not.toHaveBeenCalled();
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it.each(["close", "switch", "refresh", "session", "vault"])(
    "does not retry a retired Gmail read after a %s change",
    async (change) => {
      let retire!: () => void;
      const retired = new Promise<null>((resolve) => { retire = () => resolve(null); });
      let gmailReads = 0;
      mocks.statuses.mockImplementation(async (_, __, options) => {
        if (options.connector === "gmail" && ++gmailReads === 1) return retired;
        return { statuses: { gmail: "absent", calendar: "absent" }, managed: {}, readable: {} };
      });
      const detail = (id: string) => (
        <PrivateOwnerConnectorsPanel open surface="profile" activeConnector={id} onBack={vi.fn()} />
      );
      const view = render(detail("gmail"));
      expect(screen.getByText("Checking connection")).toBeInTheDocument();
      if (change === "close") view.unmount();
      if (change === "switch") view.rerender(detail("calendar"));
      if (change === "session") mocks.authCurrent = false;
      if (change === "vault") mocks.vaultCurrent = false;
      if (change === "refresh") {
        await act(async () => { window.dispatchEvent(new Event(PRIVATE_GOOGLE_CONNECTOR_CHANGED)); });
        expect(screen.getByText("Not connected")).toBeInTheDocument();
      }
      await act(async () => { retire(); });
      expect(gmailReads).toBe(change === "switch" || change === "refresh" ? 2 : 1);
      expect(mocks.accounts.mock.calls.some(([id]) => id === "gmail")).toBe(false);
    },
  );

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
