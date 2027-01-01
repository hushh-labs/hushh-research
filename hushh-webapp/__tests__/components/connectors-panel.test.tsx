import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { state } from "./connectors-panel-mocks.fixture";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import React from "react";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HistoryConnectorsPage } from "@/components/agent/history-connectors-page";

import { Capacitor } from "@capacitor/core";
import { ConnectorsPanel, type ConnectorsPanelPresentation } from "@/components/agent/connectors-panel";
import { useGoogleConnectorTransitionReview } from '@/components/connections/google-connector-transition-review';
import { purgePrivateGoogleConnectorStatuses } from '@/lib/cache/connector-status-cache';
import { snapshotVaultSessionEpoch, advanceVaultSessionEpoch } from '@/lib/vault/session-epoch';
import { useNativeConnectors } from '@/components/profile/use-native-connectors';
import type { NativeDrawerChoice } from '@/lib/capacitor/native-drawers';

vi.mock('@/lib/capacitor/session-privacy', () => ({ nativePrivacyObservation: () => ({ state: { appIsActive: true, shielded: false } }) }));

describe('private Google transition owner review', () => {
  const terms = { services: ['gmail', 'drive'] as const, scope: 'all_google_project_grants' as const };
  function ReviewHarness({ ownerId, epoch, result }: { ownerId: string; epoch: number; result: (approved: boolean) => void }) {
    const { confirmTransition, transitionDialog } = useGoogleConnectorTransitionReview(ownerId, epoch);
    return <><button onClick={() => void confirmTransition(terms).then(result)}>Review Google</button>{transitionDialog}</>;
  }
  afterEach(cleanup);

  it('retires a pending review on owner change and ignores stale native approval', async () => {
    const { result, rerender, unmount } = renderHook(
      (owner: string) => useGoogleConnectorTransitionReview(owner, snapshotVaultSessionEpoch()),
      { initialProps: 'owner-a' },
    );
    const first = vi.fn();
    act(() => { void result.current.confirmTransition(terms).then(first); });
    const retired = result.current.confirmation!;
    expect(retired.description).toContain('Gmail');
    expect(retired.description).toContain('Google Drive');
    expect(first).not.toHaveBeenCalled();
    rerender('owner-b');
    await waitFor(() => expect(first).toHaveBeenCalledExactlyOnceWith(false));
    const next = vi.fn();
    act(() => { void result.current.confirmTransition(terms).then(next); });
    expect(result.current.confirmation?.reviewId).not.toBe(retired.reviewId);
    act(() => retired.confirm());
    expect(result.current.transitionPending).toBe(true);
    unmount();
    await waitFor(() => expect(next).toHaveBeenCalledExactlyOnceWith(false));
  });

  it("keeps connector setup state while the access overview hides for details and returns on Back", () => {
    render(<HistoryConnectorsPage open native={false} owner="owner-a" context="chat"
      onBack={vi.fn()} onClose={vi.fn()} onExternalModalChange={vi.fn()} />);
    expect(screen.getByRole("heading", { name: "What One knows" })).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "Connector setup draft" }), { target: { value: "Unfinished setup" } });
    const pane = screen.getByRole("textbox", { name: "Connector setup draft" })
      .closest<HTMLElement>("[data-history-connectors-scroll]")!;
    pane.scrollTop = 180;
    fireEvent.click(screen.getByRole("button", { name: "Review Gmail" }));
    expect(pane.scrollTop).toBe(0);
    expect(screen.getByRole("heading", { name: "Gmail", exact: true })).toHaveFocus();
    expect(screen.queryByRole("heading", { name: "What One knows" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "What One can access" })).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Connector setup draft" })).toHaveValue("Unfinished setup");
    fireEvent.click(screen.getByRole("button", { name: "Back to connectors" }));
    expect(screen.getByRole("heading", { name: "What One knows" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Connector setup draft" })).toHaveValue("Unfinished setup");
  });
  it('waits for explicit review and rejects a tap after vault lock', async () => {
    const result = vi.fn();
    render(<ReviewHarness ownerId="owner-a" epoch={snapshotVaultSessionEpoch()} result={result} />);
    fireEvent.click(screen.getByText('Review Google'));
    const dialog = within(await screen.findByRole('alertdialog', { name: 'Replace Google access?' }));
    expect(result).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(result).toHaveBeenCalledExactlyOnceWith(false));
    fireEvent.click(screen.getByText('Review Google'));
    const approve = await screen.findByRole('button', { name: 'Replace access' });
    advanceVaultSessionEpoch();
    fireEvent.click(approve);
    await waitFor(() => expect(result.mock.calls).toEqual([[false], [false]]));
  });
  it('refuses transition approval after vault lock or missing owner', async () => {
    const result = vi.fn();
    const lockedEpoch = snapshotVaultSessionEpoch();
    const view = render(<ReviewHarness ownerId="owner-a" epoch={lockedEpoch} result={result} />);
    advanceVaultSessionEpoch();
    fireEvent.click(screen.getByText('Review Google'));
    await waitFor(() => expect(result).toHaveBeenLastCalledWith(false));
    view.rerender(<ReviewHarness ownerId={undefined as unknown as string} epoch={snapshotVaultSessionEpoch()} result={result} />);
    fireEvent.click(screen.getByText('Review Google'));
    await waitFor(() => expect(result).toHaveBeenCalledTimes(2));
    expect(result).toHaveBeenLastCalledWith(false);
  });
});

const callbacks = {
  onBack: vi.fn(),
  onAvailableChange: vi.fn(),
  onExternalModalChange: vi.fn(),
  onPrepareRecovery: vi.fn(async () => "ready" as const),
  onClearRecovery: vi.fn(async () => undefined),
};
const catalogItem = {
  connectorId: "example_docs",
  displayName: "Example Docs",
  description: "Read selected files",
  authStyle: "oauth",
  status: "not_connected",
};
const overview = (connectors: typeof catalogItem[] = []) => ({
  connectors,
  features: { connections_panel_v2: true, google_drive_connection: true },
});
const panel = (open = true) => <ConnectorsPanel open={open} {...callbacks} />;

describe("supported connector catalog", () => {
  beforeEach(() => {
    purgePrivateGoogleConnectorStatuses();
    publishValidatedAuthSessionPrincipal({ firebaseUid: "owner-a", ownerId: "owner-a", accountGeneration: 0 });
    state.privatePlacement.mockReset().mockResolvedValue(false);
    state.ownerPodRequest.mockReset().mockImplementation(async (path: string) => new Response(JSON.stringify({ connectorId: path.split('/')[1], status: 'connected', capabilities: { read: true, manage: false }, accessLevel: 'read' })));
    state.user.uid = "owner-a";
    state.token = "synthetic-owner-token";
    state.overview.mockReset().mockResolvedValue(overview());
    state.startOAuthConnect.mockReset();
    state.documents.mockReset().mockResolvedValue([]);
    state.liveBackground.mockReset().mockResolvedValue(true);
    state.setLiveBackground.mockReset().mockImplementation(async (_token: string, enabled: boolean) => enabled);
    state.push.mockReset();
    state.calendarRefresh.mockReset();
    state.calendarDisconnect.mockReset().mockResolvedValue({ connected: false, status: "disconnected" });
    state.calendarStartConnect.mockReset().mockResolvedValue({
      authorize_url: "https://accounts.google.com/o/oauth2/v2/auth?synthetic=calendar&redirect_uri=http%3A%2F%2Flocalhost%2Fone%2Fprofile%2Fgoogle%2Foauth%2Freturn",
      redirect_uri: "http://localhost:3000/one/profile/google/oauth/return",
      expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
    });
    state.calendarStatus.mockReset().mockResolvedValue({ configured: true, connected: false, status: "disconnected" });
    state.calendarStartNativeConnect.mockReset();
    state.calendarCompleteNativeConnect.mockReset();
    state.connectCalendar.mockReset();
    state.user.getIdToken.mockResolvedValue("synthetic-firebase-token");
    state.calendar = { connected: false, loaded: true, error: null, status: { status: "disconnected" } };
    state.financial = { data: null, loading: false, error: null };
    state.gmailStatus = { connected: false, compose_permission_granted: false };
    state.gmailError = false;
    state.gmailStartConnect.mockReset();
    state.startNativeConnect.mockReset();
    state.completeNativeConnect.mockReset();
    state.connectGmail.mockReset();
    Object.values(callbacks).forEach((callback) => callback.mockClear());
  });
  afterEach(() => { cleanup(); publishValidatedAuthSessionPrincipal(null); });

  describe("private Google disconnect", () => {
    const primary = {
      accountId: "a".repeat(32), credentialId: "12345678-1234-4abc-8abc-123456789abc",
      provider: "google", status: "connected", isDefault: true, email: "primary@example.test",
      capabilities: { read: true, manage: false },
    };
    const other = { ...primary, accountId: "b".repeat(32), credentialId: "abcd1234-1234-4abc-8abc-123456789abc",
      email: "second@example.test", isDefault: false };
    const deletes = () => state.ownerPodRequest.mock.calls.filter(([, init]) => init?.method === "DELETE");

    async function openReview(connector = "calendar", multiple = false) {
      state.privatePlacement.mockResolvedValue(true);
      const pod = {
        accounts: multiple ? [primary, other] : [primary],
        remove: vi.fn(async () => Response.json({ accountId: primary.accountId, status: "absent", providerRevoked: true })),
        recheck: undefined as Promise<Response> | undefined,
      };
      state.ownerPodRequest.mockImplementation(async (path: string, init?: RequestInit) => {
        if (init?.method === "DELETE") return pod.remove();
        if (path === "connectors/" + connector + "/accounts") return pod.recheck ?? Response.json({ accounts: pod.accounts });
        return Response.json({ connectorId: path.split("/")[1], status: path === "connectors/" + connector ? "connected" : "absent",
          capabilities: { read: true, manage: false }, accessLevel: "read" });
      });
      let presentation!: ConnectorsPanelPresentation;
      const panelFor = (id: string) => <ConnectorsPanel open surface="profile" activeConnector={id} {...callbacks}
        render={model => { presentation = model; return model.webBody; }} />;
      const view = render(panelFor(connector));
      const button = await screen.findByRole("button", { name: "Disconnect primary@example.test" });
      return { pod, button, presentation: () => presentation, change: () => view.rerender(panelFor("drive")) };
    }

    it("cancels without a delete and scopes confirmation to the selected Calendar account", async () => {
      const { pod, button } = await openReview("calendar", true);
      expect(screen.queryByText("Disconnect all")).toBeNull();
      fireEvent.click(button);
      const dialog = within(await screen.findByRole("alertdialog"));
      expect(dialog.getByText(/primary@example.test/)).toBeVisible();
      expect(dialog.queryByText(/other connections are unchanged/i)).toBeNull();
      expect(deletes()).toHaveLength(0);
      fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
      expect(deletes()).toHaveLength(0);
      pod.remove.mockImplementation(async () => {
        pod.accounts = [primary];
        return Response.json({ accountId: other.accountId, status: "absent", providerRevoked: true });
      });
      fireEvent.click(screen.getByRole("button", { name: "Disconnect second@example.test" }));
      const next = within(await screen.findByRole("alertdialog"));
      expect(next.getByText(/second@example.test/)).toBeVisible();
      fireEvent.click(next.getByRole("button", { name: "Disconnect" }));
      await waitFor(() => expect(deletes()).toHaveLength(1));
      expect(deletes()[0]?.[0]).toBe(`connectors/calendar/accounts/${other.accountId}?credential_id=${other.credentialId}`);
      expect(await screen.findByRole("button", { name: "Disconnect primary@example.test" })).toBeEnabled();
      expect(screen.queryByText("second@example.test")).toBeNull();
    });

    it("uses native review, cancels on Back and ignores an old confirmation", async () => {
      const { presentation } = await openReview("drive");
      const { result, rerender } = renderHook(() => useNativeConnectors(presentation(), "owner-a", true));
      const press = (label: string) => {
        const row = result.current.pages.at(-1)!.sections.flatMap(section => section.rows).find(item => item.label === label)!;
        const action = result.current.rows.get(row.id)!;
        return () => act(async () => { await action({ rowId: row.id } as NativeDrawerChoice); });
      };
      await press("Disconnect")();
      rerender();
      expect(result.current.pages.at(-1)?.id).toBe("connector-confirm");
      expect(deletes()).toHaveLength(0);
      const retiredId = result.current.pages.at(-1)!.sections.flatMap(section => section.rows)
        .find(item => item.label === "Disconnect")!.id;
      const retired = press("Disconnect");
      act(() => { result.current.back(); });
      rerender();
      expect(presentation().confirmation).toBeNull();
      await retired();
      expect(deletes()).toHaveLength(0);
      await press("Disconnect")();
      rerender();
      expect(result.current.rows.has(retiredId)).toBe(false);
      const confirm = press("Disconnect");
      await confirm();
      await confirm();
      expect(deletes().map(([path]) => path)).toEqual([`connectors/drive/accounts/${primary.accountId}?credential_id=${primary.credentialId}`]);
    });

    it("retires both native choices on reopening the same account between renders", async () => {
      const { presentation, button } = await openReview("drive");
      fireEvent.click(button);
      const { result, rerender } = renderHook(() => useNativeConnectors(presentation(), "owner-a", true));
      const oldChoices = result.current.pages.at(-1)!.sections.flatMap(section => section.rows)
        .filter(row => ["Cancel", "Disconnect"].includes(row.label)).map(row => row.id);
      expect(oldChoices).toHaveLength(2);
      act(() => { presentation().confirmation!.cancel(); });
      fireEvent.click(button);
      rerender();
      expect(result.current.pages.at(-1)?.id).toBe("connector-confirm");
      for (const id of oldChoices) expect(result.current.rows.has(id)).toBe(false);
      expect(deletes()).toHaveLength(0);
    });

    it.each(["owner", "visit", "vault", "credential", "account", "cancel", "hub"])("rejects a stale %s during verification", async reason => {
      const { pod, button, presentation, change } = await openReview();
      fireEvent.click(button);
      let resolve!: (result: Response) => void;
      pod.recheck = new Promise<Response>(done => { resolve = done; });
      const review = presentation().confirmation!;
      act(() => { review.confirm(); });
      await waitFor(() => expect(presentation().confirmation?.busy).toBe(true));
      if (reason === "cancel") act(() => { review.cancel(); });
      if (reason === "owner") publishValidatedAuthSessionPrincipal(null);
      if (reason === "visit") change();
      if (reason === "vault") advanceVaultSessionEpoch();
      const account = reason === "credential" ? { ...primary, credentialId: other.credentialId }
        : reason === "hub" ? { ...primary, custody: "hub", credentialId: null }
        : reason === "account" ? other : primary;
      pod.recheck = undefined;
      await act(async () => { resolve(Response.json({ accounts: [account] })); });
      if (reason === "account" || reason === "credential") expect(await screen.findByText(/account could not be verified/)).toBeVisible();
      await act(async () => { review.confirm(); });
      expect(deletes()).toHaveLength(0);
    });

    it.each(["conflict", "wrong account", "still connected", "revocation failed", "revocation unknown"])("reports an unconfirmed outcome for %s", async reason => {
      const { pod, presentation } = await openReview("gmail");
      pod.remove.mockResolvedValueOnce(reason === "conflict" ? Response.json({}, { status: 409 }) : Response.json({
        accountId: reason === "wrong account" ? other.accountId : primary.accountId,
        status: reason === "still connected" ? "connected" : "absent", providerRevoked: reason === "revocation unknown" ? null : false,
      }));
      fireEvent.click(screen.getByRole("button", { name: /^Disconnect / }));
      const review = presentation().confirmation!;
      act(() => { review.confirm(); review.confirm(); });
      const expected = reason === "still connected" ? /still connected/ : reason.startsWith("revocation") ? /could not confirm revocation/ : /Could not verify the Gmail disconnect/;
      expect(await screen.findByText(expected)).toBeVisible();
      expect(deletes().map(([path]) => path)).toEqual([`connectors/gmail/accounts/${primary.accountId}?credential_id=${primary.credentialId}`]);
    });
  });

  it.each(["missing", "duplicate", "failed", "read-only", "verified"])(
    "checks the private Calendar overview against a fresh primary (%s)", async mode => {
      state.privatePlacement.mockResolvedValue(true);
      const primary = {
        accountId: "a".repeat(32), credentialId: "12345678-1234-4abc-8abc-123456789abc",
        provider: "google", status: "connected", isDefault: true, email: "primary@example.test",
        capabilities: { read: true, manage: mode !== "read-only" },
      };
      const other = { ...primary, accountId: "b".repeat(32), isDefault: mode === "duplicate",
        email: "other@example.test", capabilities: { read: true, manage: true } };
      let finish!: (response: Response) => void;
      const pending = new Promise<Response>(resolve => { finish = resolve; });
      state.ownerPodRequest.mockImplementation(async (path: string) => {
        if (path === "connectors/calendar/accounts") return pending;
        return Response.json({ connectorId: path.split("/")[1], status: "connected",
          capabilities: { read: true, manage: true }, accessLevel: "manage" });
      });
      let model: ConnectorsPanelPresentation | undefined;
      const nativeSummary = () => model?.catalog.groups.flatMap(group => group.entries)
        .find(entry => entry.id === "calendar")?.detail;
      render(<ConnectorsPanel open surface="profile" {...callbacks}
        render={value => { model = value; return value.webBody; }} />);
      const row = await screen.findByTestId("private-connector-row-calendar");
      await waitFor(() => expect(screen.getByTestId("private-connector-row-gmail"))
        .toHaveTextContent("can make changes you approve"));
      expect(row).not.toHaveTextContent("can make changes");
      expect(nativeSummary()).toBe("Checking accounts");
      await act(async () => finish(mode === "failed" ? Response.json({}, { status: 503 })
        : Response.json({ accounts: mode === "missing" ? [other] : [primary, other] })));
      const summary = mode === "verified" ? "can make changes you approve"
        : mode === "read-only" ? "reading only" : "Could not verify accounts";
      await waitFor(() => expect(row).toHaveTextContent(summary));
      expect(nativeSummary()).toContain(summary);
      expect(state.ownerPodRequest.mock.calls.filter(([path]) => path === "connectors/calendar/accounts")).toHaveLength(1);
    }
  );

  it.each([
    ["one healthy", "connected", ["ok"], "Connected as main@example.test · can make changes you approve"],
    ["main lapsed, second healthy", "needs_reauth", ["lapsed", "ok"], "Connected · main@example.test needs reconnecting"],
    ["main healthy, second lapsed", "connected", ["ok", "lapsed"], "Connected · second@example.test needs reconnecting"],
    ["main unreadable, second healthy", "connected", ["unread", "ok"], "Connected · main@example.test needs reconnecting"],
    ["main removed, second healthy", "absent", [null, "ok"], "second@example.test · can make changes you approve"],
    ["all lapsed", "needs_reauth", ["lapsed", "lapsed"], "Reconnect needed"],
    ["no read access", "connected", ["unread"], "Reconnect needed"],
    ["nothing connected", "absent", [], "Not connected"],
  ] as const)("private Calendar status with %s", async (_name, summary, logins, expected) => {
    state.privatePlacement.mockResolvedValue(true);
    const mainReads = logins[0] === "ok";
    const accounts = logins.flatMap((login, index) => login ? [{
      accountId: String(index + 1).repeat(32), credentialId: `${index + 1}2345678-1234-4abc-8abc-123456789abc`,
      provider: "google", isDefault: index === 0, email: index ? "second@example.test" : "main@example.test",
      status: login === "lapsed" ? "needs_reauth" : "connected",
      capabilities: { read: login === "ok", manage: login === "ok" },
    }] : []);
    state.ownerPodRequest.mockImplementation(async (path: string) => Response.json(
      path === "connectors/calendar/accounts" ? { accounts }
        : path === "connectors/calendar" ? { connectorId: "calendar", status: summary, capabilities: { read: mainReads, manage: mainReads } }
          : { connectorId: path.split("/")[1], status: "absent", capabilities: {} }));
    render(<ConnectorsPanel open surface="profile" {...callbacks} />);
    const row = await screen.findByTestId("private-connector-row-calendar");
    await waitFor(() => expect(row).toHaveTextContent(expected.replace("Connected as ", "")));
    if (expected !== "Reconnect needed") expect(row).not.toHaveTextContent("Reconnect needed");
  });

  it("keeps the retained Calendar row neutral while Gmail defers its inventory", async () => {
    state.privatePlacement.mockResolvedValue(true);
    state.ownerPodRequest.mockImplementation(async (path: string) => {
      if (path.endsWith("/accounts")) return Response.json({ accounts: [] });
      return Response.json({ connectorId: path.split("/")[1], status: "connected",
        capabilities: { read: true, manage: true } });
    });
    let model: ConnectorsPanelPresentation | undefined;
    render(<ConnectorsPanel open surface="profile" activeConnector="gmail" {...callbacks}
      render={value => { model = value; return value.webBody; }} />);
    await screen.findByText("No accounts found. Refresh to check access.");
    const calendar = model?.catalog.groups.flatMap(group => group.entries)
      .find(entry => entry.id === "calendar");
    expect(calendar?.detail).toBe("Connected");
    expect(state.ownerPodRequest.mock.calls.map(([path]) => path).filter(path => path.endsWith("/accounts")))
      .toEqual(["connectors/gmail/accounts"]);
  });

  it("rechecks the primary when reopening a warm private Calendar overview", async () => {
    state.privatePlacement.mockResolvedValue(true);
    let reads = 0;
    state.ownerPodRequest.mockImplementation(async (path: string) => {
      if (path === "connectors/calendar/accounts") return Response.json({ accounts: [{
        accountId: "a".repeat(32), provider: "google", status: "connected", isDefault: true,
        email: "primary@example.test", capabilities: { read: true, manage: ++reads === 1 },
        credentialId: null, custody: "hub",
      }] });
      return Response.json({ connectorId: path.split("/")[1], status: "connected",
        capabilities: { read: true, manage: true } });
    });
    const first = render(<ConnectorsPanel open surface="profile" {...callbacks} />);
    const row = await screen.findByTestId("private-connector-row-calendar");
    await waitFor(() => expect(row).toHaveTextContent("can make changes"));
    first.unmount();
    state.ownerPodRequest.mockClear();
    render(<ConnectorsPanel open surface="profile" {...callbacks} />);
    const reopened = await screen.findByTestId("private-connector-row-calendar");
    await waitFor(() => expect(reopened).toHaveTextContent("reading only"));
    expect(reads).toBe(2);
    expect(state.ownerPodRequest.mock.calls.map(([path]) => path)).toEqual(["connectors/calendar/accounts"]);
  });

  it("drops a private Calendar write summary while rechecking a previously verified primary", async () => {
    state.privatePlacement.mockResolvedValue(true);
    let finish!: (value: Response) => void;
    const pending = new Promise<Response>(resolve => { finish = resolve; });
    let reads = 0;
    const primary = {
      accountId: "a".repeat(32), credentialId: "12345678-1234-4abc-8abc-123456789abc",
      provider: "google", status: "connected", isDefault: true, email: "primary@example.test",
      capabilities: { read: true, manage: true },
    };
    state.ownerPodRequest.mockImplementation(async (path: string) => {
      if (path === "connectors/calendar/accounts") {
        return ++reads === 1 ? Response.json({ accounts: [primary] }) : pending;
      }
      return Response.json({ connectorId: path.split("/")[1], status: "connected",
        capabilities: { read: true, manage: true } });
    });
    let model: ConnectorsPanelPresentation | undefined;
    render(<ConnectorsPanel open surface="profile" {...callbacks}
      render={value => { model = value; return value.webBody; }} />);
    const row = await screen.findByTestId("private-connector-row-calendar");
    await waitFor(() => expect(row).toHaveTextContent("can make changes"));
    let refreshed!: Promise<boolean>;
    await act(async () => { refreshed = model!.catalog.retry(); });
    expect(row).not.toHaveTextContent("can make changes");
    await act(async () => {
      finish(Response.json({ accounts: [{ ...primary, capabilities: { read: true, manage: false } }] }));
      await refreshed;
    });
    expect(row).toHaveTextContent("reading only");
    expect(reads).toBe(2);
    expect(state.calendarStartConnect).not.toHaveBeenCalled();
  });

  it("withholds web and native Calendar actions until verified and recovers with Refresh", async () => {
    state.privatePlacement.mockResolvedValue(true);
    let failCheck!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { failCheck = resolve; });
    let checks = 0;
    state.ownerPodRequest.mockImplementation(async (path: string) => {
      if (path === "connectors/calendar" && ++checks === 1) return pending;
      return Response.json({ connectorId: path.split("/")[1], status: "absent" });
    });
    let presentation: ConnectorsPanelPresentation | undefined;
    const actions = () => presentation?.detail?.kind === "private-google"
      ? presentation.detail.actions.map(item => item.label) : [];
    render(<ConnectorsPanel open surface="profile" activeConnector="calendar" {...callbacks}
      render={model => { presentation = model; return model.webBody; }} />);
    const detail = within(await screen.findByTestId("private-connector-detail-calendar"));
    expect(detail.getByText("Checking connection")).toBeVisible();
    expect(detail.queryByRole("button", { name: /^(Connect|Disconnect)$/ })).toBeNull();
    expect(actions()).toEqual(["Refresh"]);
    await act(async () => { failCheck(Response.json({}, { status: 503 })); });
    expect(await detail.findByText("Your agent could not verify this connection")).toBeVisible();
    expect(detail.queryByRole("button", { name: /^(Connect|Disconnect)$/ })).toBeNull();
    expect(actions()).toEqual(["Refresh"]);
    fireEvent.click(detail.getByRole("button", { name: "Refresh connection" }));
    expect(await detail.findByRole("button", { name: "Connect" })).toBeEnabled();
    expect(actions()).toEqual(["Connect", "Refresh"]);
    expect(checks).toBe(2);
  });

  it("finishes Calendar and its forced recheck while Drive remains pending", async () => {
    state.privatePlacement.mockResolvedValue(true);
    let releaseDrive!: (response: Response) => void;
    const drive = new Promise<Response>(resolve => { releaseDrive = resolve; });
    const requests = (path: string) => state.ownerPodRequest.mock.calls.filter(([url]) => url === path).length;
    state.ownerPodRequest.mockImplementation(async (path: string) => {
      if (path === "connectors/drive") return drive;
      if (path === "connectors/calendar/accounts") return Response.json({ accounts: [{
        accountId: "a".repeat(32), provider: "google", status: "connected", isDefault: true,
        email: "primary@example.test", capabilities: { read: true, manage: requests(path) === 1 },
        credentialId: null, custody: "hub",
      }] });
      return Response.json({ connectorId: path.split("/")[1], status: "connected",
        capabilities: { read: true, manage: true }, accessLevel: "manage" });
    });
    render(<ConnectorsPanel open surface="profile" activeConnector="calendar" {...callbacks} />);
    const detail = within(await screen.findByTestId("private-connector-detail-calendar"));
    try {
      expect(await detail.findByText("Primary · Reading & changes")).toBeVisible();
      expect(requests("connectors/drive")).toBe(1);
      expect(requests("connectors/calendar")).toBe(1);
      const refresh = detail.getByRole("button", { name: "Refresh connection" });
      fireEvent.click(refresh);
      expect(await detail.findByText("Primary · Reading only")).toBeVisible();
      expect(refresh).toBeEnabled();
      expect(detail.queryByRole("button", { name: /^(Connect|Disconnect)$/ })).toBeNull();
      expect(requests("connectors/drive")).toBe(1);
      expect(requests("connectors/calendar")).toBe(2);
      expect(requests("connectors/calendar/accounts")).toBe(2);
    } finally {
      await act(async () => { releaseDrive(Response.json({}, { status: 503 })); });
    }
    expect(detail.getByText("Primary · Reading only")).toBeVisible();
  });

  it("verifies hosted Calendar access and drops stale permissions when the account check fails", async () => {
    state.privatePlacement.mockResolvedValue(true);
    let reads = 0;
    state.ownerPodRequest.mockImplementation(async (path: string) => {
      if (path === "status") return Response.json({ background_prep_enabled: true, background_prep_calendar: true });
      if (path === "connectors/calendar/accounts") {
        if (++reads === 3) return Response.json({}, { status: 503 });
        return Response.json({ accounts: [{
          accountId: "a".repeat(32), provider: "google", status: "connected", isDefault: true,
          email: "primary@example.test", capabilities: { read: true, manage: reads === 1 },
          ...(reads === 1 ? { credentialId: "hub-calendar:default:0123456789abcdef" }
            : { credentialId: null, custody: "hub" }),
        }] });
      }
      return Response.json({ connectorId: path.split("/")[1], status: "connected",
        capabilities: { read: true, manage: true }, accessLevel: "manage" });
    });
    render(<ConnectorsPanel open surface="profile" activeConnector="calendar" {...callbacks} />);
    const detail = within(await screen.findByTestId("private-connector-detail-calendar"));
    expect(await detail.findByText("Primary · Reading & changes")).toBeVisible();
    expect(detail.getAllByText("Allowed · review required")).toHaveLength(3);
    expect(detail.queryByRole("button", { name: /Disconnect|Add another account/ })).toBeNull();
    const refresh = () => fireEvent.click(detail.getByRole("button", { name: "Refresh connection" }));
    refresh();
    expect(await detail.findByText("Primary · Reading only")).toBeVisible();
    expect(detail.getByRole("switch", { name: /Calendar background preparation/ })).toBeChecked();
    // Plain words, and no "On" beside a switch that already shows it (UAT-11).
    expect(detail.getByText("Lets One look when there is something new in Google Calendar while you’re away, up to 24 times a day, to prepare drafts and save useful details. It can’t send or delete anything.")).toBeVisible();
    expect(detail.queryByText(/durable takeaways|^On ·/)).toBeNull();
    expect(detail.queryByText("Allowed · review required")).toBeNull();
    expect(detail.getByRole("button", { name: "Allow changes" })).toBeEnabled();
    refresh();
    expect(await detail.findByText(/Could not verify accounts/)).toBeVisible();
    expect(detail.queryByText(/primary@example.test|Accounts checked|Allowed|Allow changes/)).toBeNull();
    expect(detail.queryByRole("button", { name: /Disconnect|Add another account/ })).toBeNull();
    expect(reads).toBe(3);
  });

  it.each([true, false])("keeps one Disconnect per account and puts Allow changes with the permissions (edit access: %s)", async manage => {
    state.privatePlacement.mockResolvedValue(true);
    state.ownerPodRequest.mockImplementation(async (path: string) => {
      if (path === "connectors/calendar/accounts") return Response.json({ accounts: [{
        accountId: "a".repeat(32), credentialId: "12345678-1234-4abc-8abc-123456789abc",
        provider: "google", status: "connected", isDefault: true, email: "primary@example.test",
        capabilities: { read: true, manage },
      }] });
      return Response.json({ connectorId: path.split("/")[1], status: "connected",
        capabilities: { read: true, manage }, accessLevel: manage ? "manage" : "read" });
    });
    let presentation: ConnectorsPanelPresentation | undefined;
    render(<ConnectorsPanel open surface="profile" activeConnector="calendar" {...callbacks}
      render={model => { presentation = model; return model.webBody; }} />);
    const detail = within(await screen.findByTestId("private-connector-detail-calendar"));
    const accounts = within(await detail.findByTestId("private-calendar-accounts-group"));

    expect(detail.getAllByRole("button", { name: /Disconnect/ })).toHaveLength(1);
    expect(accounts.getByRole("button", { name: "Disconnect primary@example.test" })).toBeEnabled();
    expect(accounts.getByRole("button", { name: "Refresh connection" })).toBeEnabled();
    const bar = document.querySelector<HTMLElement>('[data-connector-action-bar="true"]')!;
    expect(within(bar).getAllByRole("button").map(item => item.textContent)).toEqual(["Add another account"]);

    const permissions = within(detail.getByRole("group", { name: "Calendar permissions" }));
    if (manage) expect(detail.queryByRole("button", { name: "Allow changes" })).toBeNull();
    else {
      expect(permissions.getByText(/You still confirm each change/)).toBeVisible();
      expect(permissions.getByRole("button", { name: "Allow changes" })).toBeEnabled();
    }
    const nativeActions = presentation?.detail?.kind === "private-google"
      ? presentation.detail.actions.map(item => item.label) : [];
    expect(nativeActions).toEqual(["Add another account", ...(manage ? [] : ["Allow changes"]), "Refresh"]);
  });

  it("shows the checked primary account and clears its details when the next lookup fails", async () => {
    state.privatePlacement.mockResolvedValue(true);
    let reads = 0;
    state.ownerPodRequest.mockImplementation(async (path: string) => {
      if (path === "connectors/gmail/accounts") {
        reads++;
        if (reads > 1) return new Response("offline", { status: 500 });
        return Response.json({ accounts: [{
          accountId: "a".repeat(32), credentialId: "12345678-1234-4abc-8abc-123456789abc",
          provider: "google", status: "connected", isDefault: true, email: "primary@example.test",
          capabilities: { read: false, manage: true },
        }] });
      }
      return Response.json({ connectorId: path.split("/")[1], status: "connected",
        capabilities: { read: false, manage: true }, accessLevel: "manage" });
    });
    render(<ConnectorsPanel open surface="profile" activeConnector="gmail" {...callbacks} />);
    const detail = within(await screen.findByTestId("private-connector-detail-gmail"));
    expect(await detail.findByText("Primary · Read access not granted")).toBeVisible();
    expect(detail.getByText("primary@example.test")).toBeVisible();
    expect(detail.getByText(/Accounts checked/)).toBeVisible();
    expect(reads).toBe(1);
    fireEvent.click(detail.getByRole("button", { name: "Refresh connection" }));
    expect(await detail.findByText(/Could not verify accounts/)).toBeVisible();
    expect(detail.queryByText(/primary@example.test|Accounts checked|Reading only/)).toBeNull();
    expect(reads).toBe(2);
  });

  it('private placement mounts only pod connectors, uses 1-row progressive disclosure, and drills cleanly into Google and Plaid details', async () => {
    state.privatePlacement.mockResolvedValue(true);
    state.ownerPodRequest.mockImplementation(async (path: string) => Response.json(path === "connectors/gmail/accounts"
      ? { accounts: [{
          accountId: "a".repeat(32), credentialId: "12345678-1234-4abc-8abc-123456789abc",
          provider: "google", status: "connected", isDefault: true, email: "primary@example.test",
          capabilities: { read: true, manage: false },
        }] }
      : { connectorId: path.split('/')[1], status: 'connected', capabilities: { read: true, manage: false }, accessLevel: 'read' }));
    state.financial = {
      loading: false,
      error: null,
      data: {
        data: {
          connections_v1: {
            item_1: {
              item_id: "item_1",
              institution_name: "First Platypus Bank",
              status: "active",
              last_refreshed_at: "2026-11-19T12:00:00Z",
            },
          },
          derived_v1: {
            schema: "plaid-derived-v1",
            net_worth: { value: 115000 },
            liquid_cash: { value: 50000 },
            investable_assets: { value: 65000 },
          },
          summary: {
            schema: "plaid-summary-v1",
            net_worth_band: "$100k-$250k",
          },
        },
      },
    };
    const view = render(<ConnectorsPanel open surface="profile" showAccessDetails {...callbacks} />);
    expect(await screen.findByTestId('private-google-connectors')).toBeInTheDocument();
    expect(await screen.findByTestId('private-plaid-connectors')).toBeInTheDocument();
    expect(screen.getByTestId('private-connector-row-plaid')).toBeInTheDocument();
    expect(screen.getByTestId('private-stripe-settings-group')).toBeInTheDocument();
    expect(document.querySelector('img[data-connector-brand="plaid"][src="/icons/connectors/plaid.svg"]')).not.toBeNull();
    expect(document.querySelector('img[data-connector-brand="stripe"][src="/icons/connectors/stripe.svg"]')).not.toBeNull();
    expect(screen.getByText('Use your calendar to help plan your time.')).toBeInTheDocument();
    expect(await screen.findAllByText('Connected · reading only')).toHaveLength(2);
    // Strict 1-row progressive disclosure: root list keeps action buttons and bank sub-rows inside detail views.
    expect(screen.queryByRole('button', { name: 'Allow changes' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('private-plaid-bank-item_1')).not.toBeInTheDocument();
    // Four connection summaries, plus the Calendar accounts the primary summary cannot describe.
    expect(state.ownerPodRequest).toHaveBeenCalledTimes(5);
    expect(state.overview).not.toHaveBeenCalled();
    expect(state.calendarStartNativeConnect).not.toHaveBeenCalled();

    // Drilling into Gmail exposes Allow changes, the account's Disconnect, quiet Refresh connection icon, and Background preparation.
    fireEvent.click(within(screen.getByTestId('private-connector-row-gmail')).getByRole('button'));
    const gmailDetail = await screen.findByTestId('private-connector-detail-gmail');
    expect(await within(gmailDetail).findByRole('button', { name: 'Allow changes' })).toBeEnabled();
    expect(within(gmailDetail).getAllByRole('button', { name: /Disconnect/ })).toHaveLength(1);
    expect(within(gmailDetail).getByRole('button', { name: 'Refresh connection' })).toBeEnabled();

    // Drilling into Plaid shows projection summary, primary Add bank, Refresh live, and connected bank Disconnect.
    let bankPresentation!: ConnectorsPanelPresentation;
    view.rerender(<ConnectorsPanel open surface="profile" activeConnector="plaid" showAccessDetails {...callbacks}
      render={model => { bankPresentation = model; return model.webBody; }} />);
    const plaidDetail = await screen.findByTestId('private-connector-detail-plaid');
    expect(within(plaidDetail).getByTestId('private-plaid-projection-summary')).toHaveTextContent('Net worth $115,000');
    expect(within(plaidDetail).getByRole('button', { name: 'Add bank' })).toHaveAttribute('data-connector-action', 'primary');
    expect(within(plaidDetail).getByRole('button', { name: 'Refresh live' })).toHaveAttribute('data-connector-action', 'secondary');
    expect(within(plaidDetail).getByText('First Platypus Bank')).toBeInTheDocument();
    expect(within(plaidDetail).getByRole('button', { name: 'Disconnect' })).toHaveAttribute('data-connector-action', 'destructive');
    const native = renderHook(() => useNativeConnectors(bankPresentation, "owner-a", true));
    const rows = native.result.current.pages.at(-1)!.sections.flatMap(section => section.rows);
    expect(rows.some(row => /Live snapshot ready/i.test(row.label ?? ""))).toBe(false);
    expect(rows.find(row => row.label === "First Platypus Bank")?.detail).toMatch(/Updated /);

    state.token = null;
    view.rerender(panel());
    expect(await screen.findByText('Sign in and unlock your vault to connect Google.')).toBeInTheDocument();
    expect(screen.queryByText('Connected · reading only')).not.toBeInTheDocument();
  });

  it("publishes retained hosting failure and retries without replacing the connector owner", async () => {
    const { RetainedProfileConnectors } = await vi.importActual<typeof import("@/components/profile/profile-connectors-section")>("@/components/profile/profile-connectors-section");
    state.privatePlacement.mockRejectedValueOnce(new Error("synthetic placement refusal"));
    const changeConnector = vi.fn();
    function RetainedHarness() {
      const [model, publish] = React.useState<ConnectorsPanelPresentation>();
      return <><RetainedProfileConnectors open connectorId={null} onConnectorChange={changeConnector} publish={publish} />
        <main>{model?.webBody}</main></>;
    }
    const view = render(<RetainedHarness />);
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("hosting could not be verified"));
    expect(state.overview).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(state.overview).toHaveBeenCalledTimes(1));
    expect(state.privatePlacement).toHaveBeenCalledTimes(2);
    view.rerender(<RetainedHarness />);
    expect(state.privatePlacement).toHaveBeenCalledTimes(2);
    expect(state.overview).toHaveBeenCalledTimes(1);
  });

  it.each([
    [true, true, true], [true, true, false], [true, false, true], [false, true, true],
  ])('checks Calendar read=%s account read=%s and manage=%s before showing changes', async (read, accountRead, manage) => {
    state.privatePlacement.mockResolvedValue(true);
    state.ownerPodRequest.mockImplementation(async (path: string) => Response.json(path === "connectors/calendar/accounts"
      ? { accounts: [{
          accountId: "a".repeat(32), credentialId: "12345678-1234-4abc-8abc-123456789abc",
          provider: "google", status: "connected", isDefault: true, email: "primary@example.test",
          capabilities: { read: accountRead, manage: true },
        }] }
      : { connectorId: path.split('/')[1], status: 'connected', accessLevel: 'manage', capabilities: { read, manage } }));
    render(<ConnectorsPanel open surface="profile" activeConnector="calendar" {...callbacks} />);
    const permissions = await screen.findByRole('group', { name: 'Calendar permissions' });
    const allowed = read && accountRead && manage;
    expect(Boolean(screen.queryByText('Primary · Reading & changes'))).toBe(allowed);
    expect(within(permissions).getByText('Create events').parentElement).toHaveTextContent(allowed ? 'Allowed · review required' : 'Not enabled');
    expect(state.calendarStartConnect).not.toHaveBeenCalled();
    expect(state.calendarStartNativeConnect).not.toHaveBeenCalled();
  });

  it("explains app access alongside the existing guarded disconnect action", async () => {
    state.calendar = { connected: true, loaded: true, error: null, status: { status: "connected" } };
    render(<ConnectorsPanel open surface="profile" showAccessDetails {...callbacks} />);
    expect(await screen.findByText("Use your calendar to help plan your time.")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect Google Calendar" }));
    expect(state.calendarDisconnect).not.toHaveBeenCalled();
    const confirmation = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirmation).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(state.calendarDisconnect).toHaveBeenCalledOnce());
  });

  it("shows real connections without roadmap placeholders", async () => {
    state.overview.mockResolvedValue(overview([catalogItem]));
    render(panel());
    expect(await screen.findByText("Example Docs")).toBeInTheDocument();
    for (const label of ["Connectors", "Google Drive", "Gmail"]) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    }
    expect(screen.getByRole("button", { name: "Connect Google Calendar" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Plaid" })).toBeInTheDocument();
    expect(screen.getByRole("searchbox", { name: "Search connectors" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Connected" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Available" })).toBeInTheDocument();
    expect(screen.queryByText(/Google Workspace MCP|Finance connection|Read access after connection/)).not.toBeInTheDocument();
    expect(screen.queryByText("Read selected files")).not.toBeInTheDocument();
    for (const label of ["Coming soon", "Notion", "HubSpot", "Attio", "Shopify", "Circle"]) {
      expect(screen.queryByText(label)).not.toBeInTheDocument();
    }
  });

  it("shows built-in Drive when the external registry is empty", async () => {
    render(panel());
    expect(await screen.findByText("Google Drive")).toBeInTheDocument();
  });

  it("opens connected Plaid details without redirecting to portfolio sources", async () => {
    state.financial.data = { data: { connections_v1: {
      "synthetic-item": { institution_name: "Synthetic Bank", status: "active", products: [] },
    } } };
    render(panel());
    fireEvent.click(await screen.findByRole("button", { name: "Plaid" }));
    expect(screen.getByText("Synthetic Bank")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeInTheDocument();
    expect(state.push).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Disconnect this bank?" });
    expect(within(dialog).getByText(/removes its connected financial records/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(state.push).not.toHaveBeenCalled();
  });

  it("does not offer a dead Drive connection action when OAuth is unconfigured", async () => {
    state.overview.mockResolvedValue(overview());
    render(panel());
    expect(await screen.findByRole("button", { name: "Check Google Drive again" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Connect Google Drive" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Manage Google Drive" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Google Drive" }));
    expect(screen.getByText("Google Drive sign-in isn’t available right now.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry Google Drive" })).toBeEnabled();
  });

  it.each([
    ["the check failed", "We couldn’t check this connection."],
    ["sign-in is off", "Google Drive sign-in isn’t available right now."],
  ])("says why Google Drive cannot connect and recovers in place when %s", async (cause, reason) => {
    const drive = (available: boolean) => ({
      connectors: [{ ...catalogItem, connectorId: "google_drive", available }],
      features: { connections_panel_v2: true, google_drive_live: false, google_drive_picker: true },
    });
    if (cause === "the check failed") state.overview.mockRejectedValue(new Error("synthetic outage"));
    else state.overview.mockResolvedValue(drive(false));
    render(panel());
    expect(await screen.findByText(reason)).toBeInTheDocument();
    expect(screen.queryByText("Unavailable")).not.toBeInTheDocument();
    expect(screen.queryByText("Check connection")).not.toBeInTheDocument();
    expect(screen.queryByText("synthetic outage")).not.toBeInTheDocument();
    state.overview.mockReset().mockResolvedValue(drive(true));
    const retry = screen.getByRole("button", { name: "Check Google Drive again" });
    expect(retry).toHaveTextContent("Try again");
    fireEvent.click(retry);
    expect(await screen.findByRole("button", { name: "Connect Google Drive" })).toBeEnabled();
    expect(screen.queryByText(reason)).not.toBeInTheDocument();
  });

  it("offers selected-file Drive connection without claiming live Drive access", async () => {
    state.overview.mockResolvedValue({
      connectors: [{ ...catalogItem, connectorId: "google_drive", available: true }],
      features: {
        connections_panel_v2: true,
        google_drive_live: false,
        google_drive_picker: true,
      },
    });
    render(panel());
    expect(await screen.findByRole("button", { name: "Connect Google Drive" })).toBeEnabled();
    expect(screen.getByText("Selected files only")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Google Drive" }));
    expect(screen.getByRole("button", { name: "Connect Google Drive" })).toBeEnabled();
    expect(screen.getByText("You can choose files after connecting. One cannot search your entire Drive with this access.")).toBeInTheDocument();
    expect(screen.queryByText("Google Drive sign-in isn’t available right now.")).not.toBeInTheDocument();
  });

  it("cancels a pending web Drive OAuth start and closes the blank popup", async () => {
    state.overview.mockResolvedValue({
      connectors: [{ ...catalogItem, connectorId: "google_drive", available: true }],
      features: {
        connections_panel_v2: true,
        google_drive_connection: true,
        google_drive_picker: true,
      },
    });
    const popupClosed = vi.fn();
    const popup = {
      closed: false,
      close: popupClosed,
      document: { title: "", body: { textContent: "" } },
      location: { replace: vi.fn() },
      sessionStorage: window.sessionStorage,
    } as unknown as Window;
    vi.spyOn(window, "open").mockReturnValue(popup);
    let startSignal: AbortSignal | undefined;
    state.startOAuthConnect.mockImplementation(
      ({ signal }: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          startSignal = signal;
          signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        }),
    );

    render(panel());
    fireEvent.click(await screen.findByRole("button", { name: "Google Drive" }));
    fireEvent.click(await screen.findByRole("button", { name: "Connect Google Drive" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel sign-in" }));

    expect(startSignal?.aborted).toBe(true);
    expect(popupClosed).toHaveBeenCalled();
    expect(popup.location.replace).not.toHaveBeenCalled();
    expect(await screen.findByText("Google Drive connection cancelled.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel sign-in" })).not.toBeInTheDocument();
  });

  it("closes the blank popup when Drive OAuth start fails", async () => {
    state.overview.mockResolvedValue({
      connectors: [{ ...catalogItem, connectorId: "google_drive", available: true }],
      features: {
        connections_panel_v2: true,
        google_drive_connection: true,
        google_drive_picker: true,
      },
    });
    const popupClosed = vi.fn();
    const popup = {
      closed: false,
      close: popupClosed,
      document: { title: "", body: { textContent: "" } },
      location: { replace: vi.fn() },
      sessionStorage: window.sessionStorage,
    } as unknown as Window;
    vi.spyOn(window, "open").mockReturnValue(popup);
    state.startOAuthConnect.mockRejectedValue(new Error("synthetic start failure"));

    render(panel());
    fireEvent.click(await screen.findByRole("button", { name: "Google Drive" }));
    fireEvent.click(await screen.findByRole("button", { name: "Connect Google Drive" }));

    expect(await screen.findByText("Google Drive sign-in could not start. Check the connection and try again.")).toBeInTheDocument();
    expect(popupClosed).toHaveBeenCalled();
    expect(popup.location.replace).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Cancel sign-in" })).not.toBeInTheDocument();
  });

  it("navigates to Google when the server clock is ahead of the Windows device", async () => {
    state.overview.mockResolvedValue({
      connectors: [{ ...catalogItem, connectorId: "google_drive", available: true }],
      features: { connections_panel_v2: true, google_drive_connection: true },
    });
    const popup = {
      closed: false,
      close: vi.fn(),
      document: { title: "", body: { textContent: "" } },
      location: { replace: vi.fn() },
    } as unknown as Window;
    vi.spyOn(window, "open").mockReturnValue(popup);
    state.startOAuthConnect.mockResolvedValue({
      authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=synthetic&redirect_uri=http%3A%2F%2Flocalhost%2Fone%2Fprofile%2Fconnectors%2Foauth%2Freturn",
      attemptId: "synthetic-attempt-id",
      connectorId: "google_drive",
      // The server grants ten minutes, but its clock is 30 seconds ahead.
      expiresAt: new Date(Date.now() + 10 * 60_000 + 30_000).toISOString(),
    });

    render(panel());
    fireEvent.click(await screen.findByRole("button", { name: "Google Drive" }));
    fireEvent.click(await screen.findByRole("button", { name: "Connect Google Drive" }));

    await waitFor(() => expect(popup.location.replace).toHaveBeenCalledOnce());
    expect(screen.queryByText("Google Drive could not finish this action. Check the connection and try again.")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel sign-in" }));
    expect(popup.close).toHaveBeenCalled();
  });

  it("offers no connect path for a registry row the server does not mark as a curated provider", async () => {
    state.overview.mockResolvedValue(overview([
      { ...catalogItem, connectorId: "notion", displayName: "Notion" },
      { ...catalogItem, connectorId: "hubspot", displayName: "HubSpot" },
      catalogItem,
    ]));
    const { container } = render(panel());
    expect(await screen.findByText("Example Docs")).toBeInTheDocument();
    // No curatedOAuth flag from the server means no Connect or Disconnect action.
    expect(screen.queryByRole("button", { name: /Connect (Notion|HubSpot)/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Disconnect (Notion|HubSpot)/ })).not.toBeInTheDocument();
    for (const provider of ["gmail", "drive", "calendar", "plaid"]) {
      expect(container.querySelector(`img[src="/icons/connectors/${provider}.svg"]`)).not.toBeNull();
    }
  });

  describe("connector brand marks", () => {
    const row = (connectorId: string, displayName: string) => ({
      ...catalogItem,
      connectorId,
      displayName,
      available: true,
      curatedOAuth: true,
      catalogCard: true,
    });

    it("shows Attio's own mark, inverted on the dark theme, and keeps the other marks as they were", async () => {
      state.overview.mockResolvedValue({
        connectors: [row("attio", "Attio"), catalogItem],
        features: { connections_panel_v2: true, curated_mcp_connectors: true },
      });
      const { container } = render(panel());
      expect(await screen.findByText("Example Docs")).toBeInTheDocument();
      const attio = container.querySelector('img[src="/icons/connectors/attio.svg"]');
      expect(attio).not.toBeNull();
      expect(attio).toHaveClass("dark:invert");
      // Colour marks are never inverted; Plaid (also single-colour) still is.
      expect(container.querySelector('img[src="/icons/connectors/gmail.svg"]')).not.toHaveClass("dark:invert");
      expect(container.querySelector('img[src="/icons/connectors/plaid.svg"]')).toHaveClass("dark:invert");
    });

    it("keeps Attio's official logo file exactly as the provider published it", () => {
      const file = readFileSync(join(process.cwd(), "public/icons/connectors/attio.svg"), "utf8").replaceAll("\r\n", "\n");
      expect(createHash("sha256").update(file).digest("hex")).toBe(
        "c4737394bc1e071e8f06fe22466c65279f66b508d26d4a06e95a2deaed2c2927",
      );
      expect(readFileSync(join(process.cwd(), "public/icons/connectors/README.md"), "utf8")).toContain(
        "https://attio.com/brand/v1/attio-logomark.svg",
      );
    });

    it("shows HubSpot's sprocket in its own colour, never inverted", async () => {
      state.overview.mockResolvedValue({
        connectors: [row("hubspot", "HubSpot"), catalogItem],
        features: { connections_panel_v2: true, curated_mcp_connectors: true },
      });
      const { container } = render(panel());
      expect(await screen.findByText("Example Docs")).toBeInTheDocument();
      const hubspot = container.querySelector('img[src="/icons/connectors/hubspot.svg"]');
      expect(hubspot).not.toBeNull();
      expect(hubspot).not.toHaveClass("dark:invert");
    });

    it("keeps the HubSpot glyph exactly as recorded, and says where it came from", () => {
      const dir = join(process.cwd(), "public/icons/connectors");
      const svg = readFileSync(join(dir, "hubspot.svg"), "utf8").replaceAll("\r\n", "\n");
      expect(createHash("sha256").update(svg).digest("hex")).toBe(
        "037689701fe2e70c7b5240547662e580a292cd43e7c0e0e8ea28b81c036d5260",
      );
      // The README must not present it as an official HubSpot file.
      const readme = readFileSync(join(dir, "README.md"), "utf8");
      expect(readme).toContain("NOT an official HubSpot file");
      expect(readme).toContain("simple-icons@16.34.0");
    });

    it("shows Notion's mark, inverted on the dark theme", async () => {
      state.overview.mockResolvedValue({
        connectors: [row("notion", "Notion"), catalogItem],
        features: { connections_panel_v2: true, curated_mcp_connectors: true },
      });
      const { container } = render(panel());
      expect(await screen.findByText("Example Docs")).toBeInTheDocument();
      const notion = container.querySelector('img[src="/icons/connectors/notion.svg"]');
      expect(notion).not.toBeNull();
      // Single-colour black: it would vanish on the dark theme without the inversion.
      expect(notion).toHaveClass("dark:invert");
    });

    it("keeps the Notion mark exactly as recorded, and says where it came from", () => {
      const dir = join(process.cwd(), "public/icons/connectors");
      const svg = readFileSync(join(dir, "notion.svg"), "utf8").replaceAll("\r\n", "\n");
      expect(createHash("sha256").update(svg).digest("hex")).toBe(
        "b17d2a2b592a06252efef522d5205f0c7a958f748d40df1011ed081417e42f85",
      );
      // The README must not present it as an official Notion file.
      const readme = readFileSync(join(dir, "README.md"), "utf8");
      expect(readme).toContain("NOT an official Notion file");
      expect(readme).toContain("simple-icons@16.34.0");
    });

    it("does not invent a logo for a connector that has no mark here", async () => {
      state.overview.mockResolvedValue({
        connectors: [row("example_unlisted", "Example Unlisted"), catalogItem],
        features: { connections_panel_v2: true, curated_mcp_connectors: true },
      });
      const { container } = render(panel());
      expect(await screen.findByText("Example Docs")).toBeInTheDocument();
      expect(container.querySelector('img[src="/icons/connectors/example_unlisted.svg"]')).toBeNull();
    });
  });

  describe("curated CRM connector (HubSpot)", () => {
    const hubspot = {
      ...catalogItem,
      connectorId: "hubspot",
      displayName: "HubSpot",
      available: true,
      curatedOAuth: true,
      catalogCard: true,
    } as typeof catalogItem & { available: boolean; curatedOAuth: boolean; catalogCard: boolean };
    const notion = { ...hubspot, connectorId: "notion", displayName: "Notion" };
    const attio = { ...hubspot, connectorId: "attio", displayName: "Attio" };
    const withFlag = (connectors: object[], enabled = true) => ({
      connectors,
      features: { connections_panel_v2: true, curated_mcp_connectors: enabled },
    });
    const realLocation = window.location;
    let assign: ReturnType<typeof vi.fn>;
    beforeEach(() => {
      assign = vi.fn();
      // The full-page tests below run the blocked-popup fallback; the in-session
      // popup describe at the end of this block opens a window instead.
      vi.spyOn(window, "open").mockReturnValue(null);
      Object.defineProperty(window, "location", {
        configurable: true,
        value: { origin: "https://uat.one.hushh.ai", assign },
      });
      state.startOAuthConnect.mockReset().mockResolvedValue({
        authorizeUrl: "https://mcp.hubspot.com/oauth/authorize/user?state=signed&redirect_uri=https%3A%2F%2Fuat.one.hushh.ai%2Fone%2Fprofile%2Fconnectors%2Foauth%2Freturn",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        attemptId: "attempt-abcdefghijklmnopqrstuvwxyz0123456789",
        connectorId: "hubspot",
      });
      state.disconnect.mockReset().mockResolvedValue({ status: "revoked", connectorId: "hubspot" });
    });
    afterEach(() => {
      Object.defineProperty(window, "location", { configurable: true, value: realLocation });
      vi.mocked(window.open).mockRestore();
      // eslint-disable-next-line no-restricted-globals -- Clear the synthetic handoff marker.
      sessionStorage.clear();
    });

    it("keeps a server-declared unavailable card visible with a plain reason while the rollout flag is off", async () => {
      state.overview.mockResolvedValue(withFlag([{ ...hubspot, available: false, catalogState: "unavailable" }, catalogItem], false));
      render(panel());
      expect(await screen.findByText("Example Docs")).toBeInTheDocument();
      expect(screen.getByText("HubSpot")).toBeInTheDocument();
      expect(screen.getAllByText("Not available right now. Check back later.").length).toBeGreaterThan(0);
      expect(screen.queryByText("Unavailable")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Connect HubSpot" })).not.toBeInTheDocument();
      expect(state.startOAuthConnect).not.toHaveBeenCalled();
    });

    it("renders server-declared catalog cards with their pending states and no OAuth action", async () => {
      state.overview.mockResolvedValue(withFlag([
        { ...hubspot, curatedOAuth: false, available: false, catalogState: "setup_pending" },
        { ...notion, curatedOAuth: false, available: false, catalogState: "discovery_pending" },
        { ...attio, available: false, catalogState: "unavailable" },
      ]));
      render(panel());
      for (const [provider, stateLabel] of [
        ["HubSpot", "Setup pending"],
        ["Notion", "Discovery pending"],
        ["Attio", "Not available right now. Check back later."],
      ]) {
        expect(await screen.findByText(provider)).toBeInTheDocument();
        expect(screen.getAllByText(stateLabel).length).toBeGreaterThan(0);
        expect(screen.queryByRole("button", { name: `Connect ${provider}` })).not.toBeInTheDocument();
      }
      expect(screen.queryByText("Unavailable")).not.toBeInTheDocument();
      expect(state.startOAuthConnect).not.toHaveBeenCalled();
    });

    it("shows catalog loading and retries before enabling a server-approved card", async () => {
      let rejectOverview!: (reason?: unknown) => void;
      state.overview
        .mockImplementationOnce(() => new Promise<ReturnType<typeof withFlag>>((_, reject) => {
          rejectOverview = reject;
      }))
        .mockResolvedValueOnce(withFlag([hubspot]));
      render(panel());
      const loadingStatus = await screen.findByText("Loading connector catalog");
      expect(loadingStatus).toHaveAttribute("role", "status");

      await act(async () => rejectOverview(new Error("synthetic unavailable")));
      const unavailableStatus = await screen.findByText("Connector catalog unavailable. Try again.");
      expect(unavailableStatus).toHaveAttribute("role", "status");

      fireEvent.click(screen.getByRole("button", { name: "Retry connector catalog" }));
      expect(await screen.findByRole("button", { name: "Connect HubSpot" })).toBeEnabled();
      expect(state.overview).toHaveBeenCalledTimes(2);
      expect(screen.queryByText("Connector catalog unavailable. Try again.")).not.toBeInTheDocument();
    });

    it("keeps a connected connector reachable for disconnect while rollout is off", async () => {
      state.overview.mockResolvedValue(withFlag([{ ...hubspot, status: "connected" }], false));
      render(panel());
      const connected = await screen.findByRole("region", { name: "Connected" });
      expect(await within(connected).findByText("HubSpot")).toBeInTheDocument();
      fireEvent.click(within(connected).getByRole("button", { name: "Disconnect HubSpot" }));
      const dialog = await screen.findByRole("alertdialog", { name: "Disconnect this connector?" });
      fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
      await waitFor(() =>
        expect(state.disconnect).toHaveBeenCalledWith({
          vaultOwnerToken: "synthetic-owner-token",
          connectorId: "hubspot",
        }),
      );
    });

    it.each([
      ["revoked", "Disconnected."],
      ["failed", "Disconnected in One. HubSpot did not confirm revoking access; remove it in HubSpot if needed."],
      ["unavailable", "Disconnected in One. Remove access in HubSpot if needed."],
    ])("tells the person what happened to the provider's copy of the grant (%s)", async (outcome, message) => {
      state.disconnect.mockReset().mockResolvedValue({ status: "revoked", connectorId: "hubspot", revocationOutcome: outcome });
      state.overview.mockResolvedValue(withFlag([{ ...hubspot, status: "connected" }]));
      render(panel());
      fireEvent.click(await screen.findByRole("button", { name: "HubSpot" }));
      const details = screen.getByRole("region", { name: "HubSpot details" });
      fireEvent.click(within(details).getByRole("button", { name: "Disconnect" }));
      const dialog = await screen.findByRole("alertdialog", { name: "Disconnect this connector?" });
      fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
      expect(await screen.findByText(message)).toBeInTheDocument();
    });

    it("uses Reconnect needed consistently for curated connectors that need reauth or verification", async () => {
      state.overview.mockResolvedValue(withFlag([{ ...hubspot, status: "verifying" }]));
      render(panel());
      const hubspotRow = await screen.findByRole("button", { name: "HubSpot" });
      expect(screen.getAllByText("Reconnect needed").length).toBeGreaterThan(0);
      expect(screen.queryByText("Sign-in needed")).not.toBeInTheDocument();
      fireEvent.click(hubspotRow);
      const details = screen.getByRole("region", { name: "HubSpot details" });
      expect(within(details).getByText("Reconnect needed")).toBeInTheDocument();
      expect(within(details).queryByText("Sign-in needed")).not.toBeInTheDocument();
      expect(within(details).getByRole("button", { name: "Reconnect" })).toBeInTheDocument();
    });

    it("does not offer a stale grant a reconnect path while rollout is off", async () => {
      state.overview.mockResolvedValue(withFlag([{ ...hubspot, status: "verifying" }], false));
      render(panel());
      fireEvent.click(await screen.findByRole("button", { name: "HubSpot" }));
      const details = screen.getByRole("region", { name: "HubSpot details" });
      expect(
        within(details).getByText("Not available right now. You can disconnect it."),
      ).toBeInTheDocument();
      expect(within(details).queryByText("Unavailable")).not.toBeInTheDocument();
      expect(within(details).queryByRole("button", { name: "Reconnect" })).not.toBeInTheDocument();
      expect(within(details).getByRole("button", { name: "Disconnect" })).toBeInTheDocument();
      expect(state.startOAuthConnect).not.toHaveBeenCalled();
    });

    it("keeps an unavailable server-declared card visible without a connect action", async () => {
      state.overview.mockResolvedValue(withFlag([{ ...hubspot, available: false, catalogState: "unavailable" }, catalogItem]));
      render(panel());
      expect(await screen.findByText("Example Docs")).toBeInTheDocument();
      expect(screen.getByText("HubSpot")).toBeInTheDocument();
      expect(screen.getAllByText("Not available right now. Check back later.").length).toBeGreaterThan(0);
      expect(screen.queryByText("Unavailable")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Connect HubSpot" })).not.toBeInTheDocument();
      expect(state.startOAuthConnect).not.toHaveBeenCalled();
    });

    it("offers a second curated provider with no provider-specific frontend code", async () => {
      state.overview.mockResolvedValue(withFlag([hubspot, notion]));
      state.startOAuthConnect.mockReset().mockResolvedValue({
        authorizeUrl: "https://mcp.notion.com/authorize?state=signed&redirect_uri=https%3A%2F%2Fuat.one.hushh.ai%2Fone%2Fprofile%2Fconnectors%2Foauth%2Freturn",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        attemptId: "attempt-abcdefghijklmnopqrstuvwxyz0123456789",
        connectorId: "notion",
      });
      const providerPopup = {
        closed: false,
        close: vi.fn(),
        document: { title: "", body: { textContent: "" } },
        location: { replace: vi.fn() },
      };
      vi.mocked(window.open).mockReturnValue(providerPopup as unknown as Window);
      render(panel());
      expect(await screen.findByRole("button", { name: "Connect HubSpot" })).toBeInTheDocument();
      fireEvent.click(await screen.findByRole("button", { name: "Connect Notion" }));
      await waitFor(() =>
        expect(providerPopup.location.replace).toHaveBeenCalledExactlyOnceWith(
          "https://mcp.notion.com/authorize?state=signed&redirect_uri=https%3A%2F%2Fuat.one.hushh.ai%2Fone%2Fprofile%2Fconnectors%2Foauth%2Freturn",
        ),
      );
      expect(state.startOAuthConnect).toHaveBeenCalledWith(
        expect.objectContaining({ connectorId: "notion", flow: "web" }),
      );
      // The sign-in happens in the popup; this window never leaves the app.
      expect(assign).not.toHaveBeenCalled();
    });

    it("offers Disconnect for a connected connector and confirms first", async () => {
      state.overview.mockResolvedValue(withFlag([{ ...hubspot, status: "connected" }]));
      render(panel());
      fireEvent.click(await screen.findByRole("button", { name: "Disconnect HubSpot" }));
      expect(state.disconnect).not.toHaveBeenCalled();
      const dialog = await screen.findByRole("alertdialog", { name: "Disconnect this connector?" });
      fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
      await waitFor(() =>
        expect(state.disconnect).toHaveBeenCalledWith({
          vaultOwnerToken: "synthetic-owner-token",
          connectorId: "hubspot",
        }),
      );
    });

    it("clears a pending disconnect after same-owner token renewal", async () => {
      let settle!: (value: unknown) => void;
      state.disconnect.mockImplementation(() => new Promise((done) => { settle = done; }));
      state.overview.mockResolvedValue(withFlag([{ ...hubspot, status: "connected" }]));
      const view = render(panel());
      fireEvent.click(await screen.findByRole("button", { name: "Disconnect HubSpot" }));
      const dialog = await screen.findByRole("alertdialog", { name: "Disconnect this connector?" });
      fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
      expect(await screen.findByText("Disconnecting")).toBeInTheDocument();
      state.token = "renewed-owner-token";
      view.rerender(panel());
      await waitFor(() => expect(screen.queryByText("Disconnecting")).not.toBeInTheDocument());
      expect(screen.getByRole("button", { name: "Disconnect HubSpot" })).toBeEnabled();
      await act(async () => settle({ status: "revoked", connectorId: "hubspot" }));
      expect(screen.getByRole("button", { name: "Disconnect HubSpot" })).toBeEnabled();
    });

    it("treats a connection stuck before verification as needing sign-in", async () => {
      state.overview.mockResolvedValue(withFlag([{ ...hubspot, status: "verifying" }]));
      render(panel());
      const available = await screen.findByRole("region", { name: "Available" });
      const connected = screen.getByRole("region", { name: "Connected" });
      expect(
        await within(available).findByRole("button", { name: "Reconnect HubSpot" }),
      ).toBeInTheDocument();
      expect(within(connected).queryByText("HubSpot")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Disconnect HubSpot" })).not.toBeInTheDocument();
      expect(screen.queryByText(/choose files/)).not.toBeInTheDocument();
    });

    it("offers Reconnect when sign-in is needed", async () => {
      state.overview.mockResolvedValue(withFlag([{ ...hubspot, status: "needs_reauth" }]));
      render(panel());
      expect(await screen.findByRole("button", { name: "Reconnect HubSpot" })).toBeInTheDocument();
    });

    describe("signs in inside the session", () => {
      const ATTEMPT_KEY = "one_curated_popup_attempt_v1";
      const AUTHORIZE_URL = "https://mcp.hubspot.com/oauth/authorize/user?state=signed&redirect_uri=https%3A%2F%2Fuat.one.hushh.ai%2Fone%2Fprofile%2Fconnectors%2Foauth%2Freturn";
      const fakePopup = () =>
        ({
          closed: false,
          close: vi.fn(),
          document: { title: "", body: { textContent: "" } },
          location: { replace: vi.fn() },
        }) as unknown as Window & { close: ReturnType<typeof vi.fn>; location: { replace: ReturnType<typeof vi.fn> } };
      const settlementOf = (outcome = "succeeded") => {
        const attempt = JSON.parse(window.localStorage.getItem(ATTEMPT_KEY) ?? "null") as {
          connectorId: string; attemptId: string; expiresAt: number;
        };
        return { type: "curated_oauth_settlement", ...attempt, outcome };
      };
      const post = (data: unknown, source: unknown, origin = window.location.origin) =>
        act(async () => {
          window.dispatchEvent(new MessageEvent("message", { data, origin, source: source as Window }));
        });
      let popup: ReturnType<typeof fakePopup>;
      beforeEach(() => {
        if (typeof window.localStorage?.setItem !== "function") {
          const store = new Map<string, string>();
          Object.defineProperty(window, "localStorage", {
            configurable: true,
            value: {
              get length() { return store.size; },
              clear: () => store.clear(),
              getItem: (key: string) => store.get(key) ?? null,
              key: (index: number) => Array.from(store.keys())[index] ?? null,
              removeItem: (key: string) => { store.delete(key); },
              setItem: (key: string, value: string) => { store.set(key, value); },
            },
          });
        }
        popup = fakePopup();
        vi.mocked(window.open).mockReturnValue(popup);
      });
      afterEach(() => {
        window.localStorage.clear();
      });
      const connectHubspot = async () => {
        state.overview.mockResolvedValue(withFlag([hubspot]));
        const view = render(panel());
        fireEvent.click(await screen.findByRole("button", { name: "Connect HubSpot" }));
        return view;
      };

      it("opens the window in the click before any awaited work and never navigates this window", async () => {
        await connectHubspot();
        // Synchronous: no await happened between the click and these assertions.
        expect(window.open).toHaveBeenCalledOnce();
        expect(vi.mocked(window.open).mock.invocationCallOrder[0]).toBeLessThan(
          state.startOAuthConnect.mock.invocationCallOrder[0],
        );
        await waitFor(() => expect(popup.location.replace).toHaveBeenCalledExactlyOnceWith(AUTHORIZE_URL));
        expect(state.startOAuthConnect).toHaveBeenCalledWith(expect.objectContaining({
          vaultOwnerToken: "synthetic-owner-token",
          connectorId: "hubspot",
          redirectUri: "https://uat.one.hushh.ai/one/profile/connectors/oauth/return",
          flow: "web",
        }));
        expect(assign).not.toHaveBeenCalled();
        // eslint-disable-next-line no-restricted-globals -- No full-page handoff is saved.
        expect(sessionStorage.getItem("one_drive_chat_recovery_handoff_v1")).toBeNull();
        const marker = window.localStorage.getItem(ATTEMPT_KEY) ?? "";
        expect(marker).toContain("hubspot");
        expect(marker).not.toMatch(/synthetic-owner-token|state=signed/);
        expect(screen.getByRole("button", { name: "Cancel sign-in" })).toBeInTheDocument();
      });

      it("re-reads the owner-authenticated status when the popup settles, and only for its own popup", async () => {
        await connectHubspot();
        await waitFor(() => expect(popup.location.replace).toHaveBeenCalled());
        const before = state.overview.mock.calls.length;
        await post(settlementOf(), popup, "https://attacker.invalid");
        await post(settlementOf(), window);
        await post({ ...settlementOf(), connectorId: "notion" }, popup);
        await post({ ...settlementOf(), type: "drive_oauth_settlement" }, popup);
        expect(state.overview).toHaveBeenCalledTimes(before);
        expect(popup.close).not.toHaveBeenCalled();
        await post(settlementOf("failed"), popup);
        await waitFor(() => expect(state.overview).toHaveBeenCalledTimes(before + 1));
        // The popup said "failed" and the re-read status is still not connected.
        expect(await screen.findByText("Sign-in did not finish. Try again.")).toBeInTheDocument();
        expect(popup.close).toHaveBeenCalled();
        expect(screen.getByRole("button", { name: "Connect" })).toBeEnabled();
        expect(screen.queryByRole("button", { name: "Cancel sign-in" })).not.toBeInTheDocument();
        expect(assign).not.toHaveBeenCalled();
      });

      it("stays in place and says why when the popup and tab are both blocked", async () => {
        // A full-page redirect would reload the app and re-lock the vault, which is
        // exactly what signing in inside the session exists to avoid.
        vi.mocked(window.open).mockReturnValue(null);
        await connectHubspot();
        expect(
          await screen.findByText("Allow pop-ups for One, then try again. Your chat and draft stay here."),
        ).toBeInTheDocument();
        expect(state.startOAuthConnect).not.toHaveBeenCalled();
        expect(assign).not.toHaveBeenCalled();
        // eslint-disable-next-line no-restricted-globals -- No full-page handoff is ever saved.
        expect(sessionStorage.getItem("one_drive_chat_recovery_handoff_v1")).toBeNull();
        expect(screen.getByRole("button", { name: "Connect" })).toBeEnabled();
      });

      it("cancels cleanly: closes the popup, clears busy and ignores a late settlement", async () => {
        await connectHubspot();
        await waitFor(() => expect(popup.location.replace).toHaveBeenCalled());
        const attempt = settlementOf();
        const before = state.overview.mock.calls.length;
        fireEvent.click(screen.getByRole("button", { name: "Cancel sign-in" }));
        expect(await screen.findByText("Sign-in cancelled.")).toBeInTheDocument();
        expect(popup.close).toHaveBeenCalled();
        expect(screen.getByRole("button", { name: "Connect" })).toBeEnabled();
        expect(screen.queryByRole("button", { name: "Cancel sign-in" })).not.toBeInTheDocument();
        await post(attempt, popup);
        expect(state.overview).toHaveBeenCalledTimes(before);
        expect(assign).not.toHaveBeenCalled();
      });

      it.each(["unmount", "close"] as const)("closes the popup when the panel leaves by %s mid sign-in", async (ending) => {
        const view = await connectHubspot();
        await waitFor(() => expect(popup.location.replace).toHaveBeenCalled());
        if (ending === "unmount") view.unmount();
        else view.rerender(panel(false));
        await waitFor(() => expect(popup.close).toHaveBeenCalled());
        expect(assign).not.toHaveBeenCalled();
      });

      it("ends the sign-in when the vault re-locks", async () => {
        const view = await connectHubspot();
        await waitFor(() => expect(popup.location.replace).toHaveBeenCalled());
        state.token = null;
        view.rerender(panel());
        await waitFor(() => expect(popup.close).toHaveBeenCalled());
        expect(assign).not.toHaveBeenCalled();
        state.token = "synthetic-owner-token";
        view.rerender(panel());
        expect(await screen.findByRole("button", { name: "Connect HubSpot" })).toBeEnabled();
        expect(screen.queryByRole("button", { name: "Cancel sign-in" })).not.toBeInTheDocument();
      });

      it("keeps the sign-in open through a routine owner-token renewal and reads status with the new token", async () => {
        // The vault renews its owner token shortly before expiry. Someone who is
        // on the provider's consent page at that moment must not lose the window.
        const view = await connectHubspot();
        await waitFor(() => expect(popup.location.replace).toHaveBeenCalled());
        advanceVaultSessionEpoch();
        state.token = "renewed-owner-token";
        view.rerender(panel());
        await waitFor(() => expect(state.overview).toHaveBeenLastCalledWith("renewed-owner-token"));
        expect(popup.close).not.toHaveBeenCalled();
        expect(screen.getByRole("button", { name: "Cancel sign-in" })).toBeInTheDocument();
        const before = state.overview.mock.calls.length;
        await post(settlementOf(), popup);
        await waitFor(() => expect(state.overview.mock.calls.length).toBeGreaterThan(before));
        expect(state.overview).toHaveBeenLastCalledWith("renewed-owner-token");
        expect(popup.close).toHaveBeenCalled();
        expect(assign).not.toHaveBeenCalled();
      });

      it("ends the sign-in when the owner changes", async () => {
        const view = await connectHubspot();
        await waitFor(() => expect(popup.location.replace).toHaveBeenCalled());
        state.user.uid = "owner-b";
        publishValidatedAuthSessionPrincipal({ firebaseUid: "owner-b", ownerId: "owner-b", accountGeneration: 0 });
        view.rerender(panel());
        await waitFor(() => expect(popup.close).toHaveBeenCalled());
        expect(assign).not.toHaveBeenCalled();
      });

      it("reports the connection when the re-read status says it is connected", async () => {
        state.overview
          .mockResolvedValueOnce(withFlag([hubspot]))
          .mockResolvedValue(withFlag([{ ...hubspot, status: "connected", accountLabel: "owner@example.invalid" }]));
        render(panel());
        fireEvent.click(await screen.findByRole("button", { name: "Connect HubSpot" }));
        await waitFor(() => expect(popup.location.replace).toHaveBeenCalled());
        await post(settlementOf(), popup);
        expect(await screen.findByText("HubSpot connected.")).toBeInTheDocument();
      });

      it("opens only one window when the button is tapped twice in the same frame", async () => {
        state.overview.mockResolvedValue(withFlag([hubspot]));
        render(panel());
        const connect = await screen.findByRole("button", { name: "Connect HubSpot" });
        act(() => {
          connect.click();
          connect.click();
        });
        expect(window.open).toHaveBeenCalledOnce();
        await waitFor(() => expect(state.startOAuthConnect).toHaveBeenCalledOnce());
      });

      it("closes the popup and re-enables Connect when the sign-in cannot start", async () => {
        state.startOAuthConnect.mockRejectedValue(new Error("synthetic start failure"));
        await connectHubspot();
        expect(await screen.findByText("Could not start HubSpot. Try again.")).toBeInTheDocument();
        expect(popup.close).toHaveBeenCalled();
        expect(popup.location.replace).not.toHaveBeenCalled();
        expect(screen.getByRole("button", { name: "Connect" })).toBeEnabled();
        expect(assign).not.toHaveBeenCalled();
      });

      it("refuses a non-https authorize URL and closes the popup", async () => {
        state.startOAuthConnect.mockResolvedValue({
          authorizeUrl: "http://evil.invalid/authorize",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          attemptId: "attempt-abcdefghijklmnopqrstuvwxyz0123456789",
          connectorId: "hubspot",
        });
        await connectHubspot();
        expect(await screen.findByText("Could not start HubSpot. Try again.")).toBeInTheDocument();
        expect(popup.location.replace).not.toHaveBeenCalled();
        expect(popup.close).toHaveBeenCalled();
        expect(window.localStorage.getItem(ATTEMPT_KEY)).toBeNull();
        expect(assign).not.toHaveBeenCalled();
      });

      it("refuses a start for a different connector and closes the popup", async () => {
        state.startOAuthConnect.mockResolvedValue({
          authorizeUrl: AUTHORIZE_URL,
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          attemptId: "attempt-abcdefghijklmnopqrstuvwxyz0123456789",
          connectorId: "notion",
        });
        await connectHubspot();
        expect(await screen.findByText("Could not start HubSpot. Try again.")).toBeInTheDocument();
        expect(popup.location.replace).not.toHaveBeenCalled();
        expect(popup.close).toHaveBeenCalled();
      });

      it("still refuses on the native app without opening a window", async () => {
        state.overview.mockResolvedValue(withFlag([hubspot]));
        render(panel());
        const connect = await screen.findByRole("button", { name: "Connect HubSpot" });
        vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
        try {
          fireEvent.click(connect);
          expect(await screen.findByText("Connect HubSpot on the web. It works here once connected.")).toBeInTheDocument();
          expect(window.open).not.toHaveBeenCalled();
          expect(state.startOAuthConnect).not.toHaveBeenCalled();
          expect(assign).not.toHaveBeenCalled();
        } finally {
          vi.mocked(Capacitor.isNativePlatform).mockRestore();
        }
      });
    });
  });

  it("does not describe a failed Drive status check as disconnected", async () => {
    state.overview.mockRejectedValue(new Error("synthetic unavailable"));
    render(<ConnectorsPanel open initialConnector="google_drive" {...callbacks} />);
    expect(await screen.findByText("Connection status unavailable")).toBeInTheDocument();
    expect(screen.queryByText("Not connected")).not.toBeInTheDocument();
    expect(screen.queryByText("Drive connection is unavailable in this session. Try again later.")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Connect Google Drive" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry Google Drive" })).toBeEnabled();
  });

  it("lets Profile hold the open connector and draws no header of its own", async () => {
    const onActiveConnectorChange = vi.fn();
    const view = render(
      <ConnectorsPanel
        open
        surface="profile"
        activeConnector={null}
        onActiveConnectorChange={onActiveConnectorChange}
        {...callbacks}
      />,
    );
    // Profile's pane header owns the title and Back.
    expect(await screen.findByRole("heading", { name: "Available" })).toBeInTheDocument();
    // Nothing is connected, so there is no empty "Connected" group to read past.
    expect(screen.queryByRole("heading", { name: "Connected" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Back to connectors" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Close connectors" })).not.toBeInTheDocument();
    expect(screen.queryByRole("searchbox", { name: "Search connectors" })).not.toBeInTheDocument();
    expect(screen.getByTestId("profile-connector-row-calendar")).toHaveTextContent(
      "Schedule & availability",
    );
    const calendarRow = screen.getByRole("button", { name: /^Google Calendar/ });
    fireEvent.click(calendarRow);
    fireEvent.click(calendarRow);
    // Asked once: a double tap never stacks two identical history entries.
    expect(onActiveConnectorChange).toHaveBeenCalledExactlyOnceWith("calendar");
    view.rerender(
      <ConnectorsPanel
        open
        surface="profile"
        activeConnector="calendar"
        onActiveConnectorChange={onActiveConnectorChange}
        {...callbacks}
      />,
    );
    expect(await screen.findByRole("region", { name: "Calendar details" })).toBeInTheDocument();
    view.rerender(
      <ConnectorsPanel open={false} surface="profile" activeConnector="calendar"
        onActiveConnectorChange={onActiveConnectorChange} {...callbacks} />,
    );
    // Leaving the feature is not a query write back into the previous panel.
    expect(onActiveConnectorChange).toHaveBeenCalledExactlyOnceWith("calendar");
  });

  it.each(["instagram", "linkedin"])("offers %s as a public-link draft without granting a connection", async (id) => {
    render(<ConnectorsPanel open surface="profile" {...callbacks} />);
    const name = id === "instagram" ? "Instagram" : "LinkedIn";
    fireEvent.click(await screen.findByRole("button", { name: `Connect ${name}`, exact: true }));
    expect(screen.getByText(/Your profile should be a public figure/)).toBeInTheDocument();
    const input = screen.getByRole("textbox", { name: "Profile link" });
    fireEvent.change(input, { target: { value: `https://www.${id}.com/example` } });
    expect(input).toHaveValue(`https://www.${id}.com/example`);
    expect(state.startOAuthConnect).not.toHaveBeenCalled();
  });

  it("offers explicit Gmail draft and organize permissions plus one-click enable-all when multiple permissions are missing", async () => {
    state.gmailStatus = {
      connected: true,
      send_permission_granted: true,
      compose_permission_granted: false,
      modify_permission_granted: false,
    };
    render(panel());
    fireEvent.click(await screen.findByRole("button", { name: "Gmail" }));
    expect(screen.getByRole("button", { name: "Enable Gmail drafts" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Enable Gmail organize" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Enable all Gmail permissions" })).toBeInTheDocument();

    state.gmailStatus = {
      connected: true,
      send_permission_granted: true,
      compose_permission_granted: true,
      modify_permission_granted: true,
    };
    cleanup();
    render(panel());
    fireEvent.click(await screen.findByRole("button", { name: "Gmail" }));
    expect(screen.queryByRole("button", { name: "Enable Gmail drafts" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Enable Gmail organize" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Enable all Gmail permissions" })).not.toBeInTheDocument();
  });

  it("requests the Gmail send grant during the first native connection", async () => {
    vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
    state.startNativeConnect.mockResolvedValue({ configured: true, server_client_id: "native-client", purpose: "send" });
    state.connectGmail.mockResolvedValue({ serverAuthCode: "one-time-code" });
    state.completeNativeConnect.mockResolvedValue(undefined);
    try {
      render(panel());
      fireEvent.click(await screen.findByRole("button", { name: "Connect Gmail" }));
      await waitFor(() => expect(state.startNativeConnect).toHaveBeenCalledWith({
        idToken: "synthetic-firebase-token", userId: "owner-a", purpose: "send",
      }));
      expect(state.connectGmail).toHaveBeenCalledWith({
        serverClientId: "native-client",
        purpose: "send",
        preserveSend: false,
        preserveModify: false,
        loginHint: "login@example.invalid",
      });
      expect(state.completeNativeConnect).toHaveBeenCalledWith({
        idToken: "synthetic-firebase-token", userId: "owner-a", serverAuthCode: "one-time-code", purpose: "send",
      });
    } finally {
      vi.mocked(Capacitor.isNativePlatform).mockRestore();
    }
  });

  // The backend refuses a native grant that drops a scope the connection holds,
  // so a modify grant made on the web must ride along when drafts are enabled.
  it("carries existing Gmail send and modify grants into native draft consent", async () => {
    vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
    state.gmailStatus = { connected: true, compose_permission_granted: false, send_permission_granted: true, modify_permission_granted: true };
    state.startNativeConnect.mockResolvedValue({ configured: true, server_client_id: "native-client", purpose: "compose" });
    state.connectGmail.mockResolvedValue({ serverAuthCode: "one-time-code" });
    state.completeNativeConnect.mockResolvedValue(undefined);
    try {
      render(panel());
      fireEvent.click(await screen.findByRole("button", { name: "Gmail" }));
      fireEvent.click(screen.getByRole("button", { name: "Enable Gmail drafts" }));
      await waitFor(() => expect(state.connectGmail).toHaveBeenCalledWith({
        serverClientId: "native-client",
        purpose: "compose",
        preserveSend: true,
        preserveModify: true,
        loginHint: "login@example.invalid",
      }));
    } finally {
      vi.mocked(Capacitor.isNativePlatform).mockRestore();
    }
  });

  it("asks before a Gmail disconnect without leaving the list", async () => {
    state.gmailStatus = { connected: true, compose_permission_granted: true };
    render(panel());
    const connected = within(await screen.findByRole("region", { name: "Connected" }));
    fireEvent.click(await connected.findByRole("button", { name: "Disconnect Gmail" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Disconnect Gmail?" });
    expect(within(dialog).getByText("Your other connections are unchanged.")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    // The question floated over the list; the person never left it.
    expect(screen.getByRole("region", { name: "Connected" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Back to connectors" })).not.toBeInTheDocument();
  });

  it("never duplicates the built-in Drive connection", async () => {
    state.overview.mockResolvedValue(overview([{ ...catalogItem, connectorId: "google_drive", displayName: "Duplicate Drive" }]));
    render(panel());
    await waitFor(() => expect(state.overview).toHaveBeenCalled());
    expect(await screen.findAllByText("Google Drive")).toHaveLength(1);
    expect(screen.queryByText("Duplicate Drive")).not.toBeInTheDocument();
  });

  it("uses Calendar and vault Plaid status without duplicate built-ins", async () => {
    state.calendar = { connected: true, loaded: true, error: null, status: { status: "connected" } };
    state.financial.data = { data: { connections_v1: { synthetic: { status: "active" } } } };
    state.overview.mockResolvedValue(overview([
      { ...catalogItem, connectorId: "calendar", displayName: "Duplicate Calendar" },
      { ...catalogItem, connectorId: "plaid", displayName: "Duplicate Plaid" },
    ]));
    render(panel());
    await waitFor(() => expect(state.overview).toHaveBeenCalled());
    const connected = within(await screen.findByRole("region", { name: "Connected" }));
    expect(connected.getByText("Google Calendar")).toBeInTheDocument();
    expect(connected.getByText("Plaid")).toBeInTheDocument();
    expect(screen.queryByText("Duplicate Calendar")).not.toBeInTheDocument();
    expect(screen.queryByText("Duplicate Plaid")).not.toBeInTheDocument();
  });

  it.each(["drawer", "profile"] as const)("shows separate Google account identities in the %s", async (surface) => {
    state.gmailStatus = { connected: true, google_email: "mail@example.invalid" };
    state.calendar = {
      connected: true, loaded: true, error: null,
      status: { status: "connected", google_email: "schedule@example.invalid" },
    };
    state.overview.mockResolvedValue({
      connectors: [{ ...catalogItem, connectorId: "google_drive", status: "connected", profile: "live", accountLabel: "files@example.invalid" }],
      features: { connections_panel_v2: true, google_drive_connection: true },
    });
    render(surface === "profile" ? <ConnectorsPanel open surface="profile" {...callbacks} /> : panel());
    expect(await screen.findByText("Connected as files@example.invalid")).toBeInTheDocument();
    expect(screen.getByText("Connected as mail@example.invalid")).toBeInTheDocument();
    expect(screen.getByText("Connected as schedule@example.invalid")).toBeInTheDocument();
    if (surface === "profile") {
      expect(screen.getByTestId("profile-connector-row-calendar")).toHaveTextContent("Connected as schedule@example.invalid");
    } else {
      fireEvent.click(screen.getByRole("button", { name: "Google Calendar", exact: true }));
      expect(within(screen.getByRole("region", { name: "Calendar details" })).getByText("Connected as schedule@example.invalid")).toBeInTheDocument();
    }
  });

  it("states that Mail is connected once, on the account line", async () => {
    state.gmailStatus = { connected: true, google_email: "mail@example.invalid" };
    render(panel());
    fireEvent.click(await screen.findByRole("button", { name: "Gmail" }));
    const mail = within(await screen.findByRole("region", { name: "Gmail" }));
    expect(mail.getByText("Connected as mail@example.invalid")).toBeInTheDocument();
    expect(mail.queryByText("Connected", { exact: true })).not.toBeInTheDocument();
  });

  it("retains each account while sign-in needs to be refreshed", async () => {
    state.gmailStatus = { connected: true, needs_reauth: true, google_email: "mail@example.invalid" };
    state.calendar = {
      connected: false, loaded: true, error: null,
      status: { status: "needs_reauth", google_email: "schedule@example.invalid" },
    };
    render(panel());
    expect(await screen.findByText("Reconnect needed · mail@example.invalid")).toBeInTheDocument();
    expect(screen.getByText("Reconnect needed · schedule@example.invalid")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Google Calendar", exact: true }));
    expect(within(screen.getByRole("region", { name: "Calendar details" })).getByText("Reconnect needed · schedule@example.invalid")).toBeInTheDocument();
  });

  it("stays connected and names the lapsed account while another Calendar account works", async () => {
    const account = (account_id: string, google_email: string, works: boolean) => ({ account_id, google_email,
      connected: works, status: works ? "connected" : "needs_reauth", access_level: works ? "manage" : null, calendar_list_access: works });
    state.calendar = { connected: false, loaded: true, error: null, status: {
      connected: false, status: "needs_reauth", google_email: "main@example.invalid", scope_csv: "",
      accounts: [account("default", "main@example.invalid", false), account("second", "second@example.invalid", true)],
    } };
    render(panel());
    expect(await screen.findByText("Connected · main@example.invalid needs reconnecting")).toBeInTheDocument();
    // The row never offers to disconnect or reconnect the integration as a whole.
    expect(screen.queryByRole("button", { name: /^(Disconnect|Reconnect|Connect) Google Calendar$/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Google Calendar", exact: true }));
    const details = within(screen.getByRole("region", { name: "Calendar details" }));
    expect(details.getByText("Reconnect needed · main@example.invalid")).toBeInTheDocument();
    expect(details.getByRole("button", { name: "Reconnect Google Calendar" })).toBeInTheDocument();
    expect(details.getByRole("button", { name: "Disconnect second@example.invalid" })).toBeInTheDocument();
    expect(details.queryByRole("button", { name: "Use another account" })).not.toBeInTheDocument();
  });

  it("keeps the recovery cue when sign-in is needed but an email is missing", async () => {
    state.gmailStatus = { connected: true, needs_reauth: true, google_email: null };
    state.calendar = { connected: false, loaded: true, error: null, status: { status: "needs_reauth", google_email: "  " } };
    render(panel());
    expect(await screen.findAllByText("Reconnect needed · account details unavailable")).toHaveLength(2);
  });

  it("does not use the app login address when provider identity is unavailable", async () => {
    state.gmailStatus = { connected: true };
    state.calendar = { connected: true, loaded: true, error: null, status: { status: "connected" } };
    render(panel());
    expect(await screen.findAllByText("Account details unavailable")).toHaveLength(2);
    expect(screen.queryByText(/login@example.invalid/)).not.toBeInTheDocument();
  });

  it("hides old provider identities when disconnected or status is unavailable", async () => {
    state.gmailStatus = { connected: true, google_email: "mail@example.invalid" };
    state.calendar = { connected: true, loaded: true, error: null, status: { status: "connected", google_email: "schedule@example.invalid" } };
    const view = render(panel());
    expect(await screen.findByText("Connected as mail@example.invalid")).toBeInTheDocument();
    state.gmailStatus = { connected: false, google_email: "mail@example.invalid" };
    state.calendar = { connected: false, loaded: true, error: null, status: { status: "disconnected", google_email: "schedule@example.invalid" } };
    view.rerender(panel());
    expect(screen.queryByText(/mail@example.invalid|schedule@example.invalid/)).not.toBeInTheDocument();
    state.gmailStatus.connected = true;
    state.gmailError = true;
    state.calendar.connected = true;
    state.calendar.error = "Status unavailable";
    view.rerender(panel());
    expect(screen.queryByText(/mail@example.invalid|schedule@example.invalid/)).not.toBeInTheDocument();
  });

  it("shows Drive authorization without claiming verification is complete", async () => {
    state.overview.mockResolvedValue({
      connectors: [{ ...catalogItem, connectorId: "google_drive", status: "verifying", profile: "live", accountLabel: "files@example.invalid" }],
      features: { connections_panel_v2: true, google_drive_connection: true, google_drive_live: true },
    });
    render(panel());
    expect(await screen.findByText("Authorized · files@example.invalid")).toBeInTheDocument();
    expect(screen.queryByText("Connected as files@example.invalid")).not.toBeInTheDocument();
  });

  it("finds a connector by its connected account email", async () => {
    state.gmailStatus = { connected: true, google_email: "mail@example.invalid" };
    state.calendar = { connected: true, loaded: true, error: null, status: { status: "connected", google_email: "schedule@example.invalid" } };
    render(panel());
    fireEvent.change(await screen.findByRole("searchbox", { name: "Search connectors" }), { target: { value: "schedule@example.invalid" } });
    expect(screen.getByRole("button", { name: "Google Calendar", exact: true })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Gmail", exact: true })).not.toBeInTheDocument();
  });

  it("filters the real connector list and restores it when search is cleared", async () => {
    state.overview.mockResolvedValue(overview([catalogItem]));
    render(panel());
    expect(await screen.findByText("Example Docs")).toBeInTheDocument();
    const search = screen.getByRole("searchbox", { name: "Search connectors" });
    fireEvent.change(search, { target: { value: "example" } });
    expect(screen.getByText("Example Docs")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Google Drive" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Gmail" })).not.toBeInTheDocument();
    fireEvent.change(search, { target: { value: "" } });
    expect(screen.getByRole("button", { name: "Google Drive" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Gmail" })).toBeInTheDocument();
  });

  it("offers Calendar connection when disconnected and a reviewed disconnect when connected", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    const view = render(panel());
    fireEvent.click(await screen.findByRole("button", { name: "Connect Google Calendar" }));
    // Connecting stays inside the drawer: no route change, no drawer exit.
    expect(callbacks.onBack).not.toHaveBeenCalled();
    expect(state.push).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole("button", { name: "Connect Google Calendar" })).toBeEnabled());
    vi.mocked(window.open).mockRestore();
    state.calendar = { connected: true, loaded: true, error: null, status: { status: "connected" } };
    view.rerender(panel());
    fireEvent.click(screen.getByRole("button", { name: "Disconnect Google Calendar" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Disconnect Google Calendar?" });
    expect(within(dialog).getByText("Your other connections are unchanged.")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(state.calendarDisconnect).toHaveBeenCalledExactlyOnceWith("synthetic-firebase-token", "owner-a"));
    await waitFor(() => expect(state.calendarRefresh).toHaveBeenCalledOnce());
  });

  it.each(["loading", "failed", "missing", "duplicate", "read-only", "unscoped", "primary-unscoped", "verified"])(
    "keeps shared Calendar summary and permissions consistent (%s)", async mode => {
      const primary = { account_id: "default", google_email: "primary@example.test", connected: true,
        status: "connected" as const, access_level: "manage" as const, calendar_list_access: true,
        scope_csv: "https://www.googleapis.com/auth/calendar.events" };
      const other = { ...primary, account_id: "other" };
      const accounts = mode === "missing" ? [other] : mode === "duplicate" ? [primary, primary]
        : [{ ...primary, scope_csv: mode === "primary-unscoped" ? "" : primary.scope_csv,
          access_level: mode === "read-only" ? "read" as const : primary.access_level }, other];
      state.calendar = { connected: true, loaded: true, error: mode === "failed" ? "unavailable" : null,
        ...{ loading: mode === "loading" },
        status: { ...primary, scope_csv: mode === "unscoped" ? "" : primary.scope_csv, accounts } };
      let model: ConnectorsPanelPresentation | undefined;
      render(<ConnectorsPanel open activeConnector="calendar" {...callbacks}
        render={value => { model = value; return value.webBody; }} />);
      const detail = await screen.findByRole("region", { name: "Calendar details" });
      const native = model?.detail;
      if (native?.kind !== "calendar") throw new Error("Calendar details missing");
      const allowed = mode === "verified";
      expect(detail.textContent?.includes("changes require approval")).toBe(allowed);
      expect(native.description.includes("changes require approval")).toBe(allowed);
      expect(native.permissions.some(row => row.status === "Allowed · review required")).toBe(allowed);
      expect(within(detail).queryAllByText("Allowed · review required").length > 0).toBe(allowed);
    }
  );

  it("shows only verified Calendar permissions and upgrades through Google's consent sheet", async () => {
    const native = vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    const readScopes = 'https://www.googleapis.com/auth/calendar.events.readonly https://www.googleapis.com/auth/calendar.freebusy';
    state.calendar = { connected: true, loaded: true, error: null, status: {
      configured: true, connected: true, status: 'connected', access_level: 'read', scope_csv: readScopes, calendar_list_access: false,
    } };
    const view = render(<ConnectorsPanel open activeConnector="calendar" {...callbacks} />);
    const permissions = await screen.findByRole('group', { name: 'Calendar permissions' });
    const permission = (label: string) => within(permissions).getByText(label).parentElement;
    expect(permission('Read events')).toHaveTextContent('Allowed');
    expect(permission('Check availability')).toHaveTextContent('Allowed');
    expect(permission('View calendars')).toHaveTextContent('Not enabled');
    expect(permission('Create events')).toHaveTextContent('Not enabled');
    expect(state.calendarStartNativeConnect).not.toHaveBeenCalled();
    state.calendarStartNativeConnect.mockResolvedValue({ server_client_id: 'native-client', access_level: 'manage', include_calendar_list: true, include_meeting_files: true, state: 'signed-state' });
    state.connectCalendar.mockResolvedValue({ serverAuthCode: 'synthetic-code' });
    state.calendarCompleteNativeConnect.mockResolvedValue({ connected: true, status: 'connected', access_level: 'read' });
    fireEvent.click(screen.getByRole('button', { name: 'Enable calendar changes' }));
    await waitFor(() => expect(state.calendarCompleteNativeConnect).toHaveBeenCalledOnce());
    expect(state.calendarStartNativeConnect).toHaveBeenCalledWith(expect.objectContaining({ accessLevel: 'manage', includeCalendarList: true }));
    expect(state.connectCalendar).toHaveBeenCalledWith(expect.objectContaining({ accessLevel: 'manage', includeCalendarList: true }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Enable calendar changes' })).toBeEnabled());
    expect(permission('Create events')).toHaveTextContent('Not enabled');

    state.calendar.status = { ...state.calendar.status, access_level: 'manage',
      scope_csv: 'https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.freebusy', calendar_list_access: true };
    view.rerender(<ConnectorsPanel open activeConnector="calendar" {...callbacks} />);
    expect(permission('View calendars')).toHaveTextContent('Allowed');
    for (const label of ['Create events', 'Reschedule events', 'Cancel events', 'Respond to invitations'])
      expect(permission(label)).toHaveTextContent('Allowed · review required');
    expect(screen.queryByRole('button', { name: 'Enable calendar changes' })).not.toBeInTheDocument();
    native.mockRestore();
  });

  it.each(['missing scopes', 'needs reauth'] as const)('does not claim Calendar changes with %s', async reason => {
    state.calendar = { connected: reason !== 'needs reauth', loaded: true, error: null, status: {
      connected: true, status: reason === 'needs reauth' ? 'needs_reauth' : 'connected', access_level: 'manage', scope_csv: '',
    } };
    render(<ConnectorsPanel open activeConnector="calendar" {...callbacks} />);
    await screen.findByRole('region', { name: 'Calendar details' });
    expect(screen.queryByText('Allowed · review required')).not.toBeInTheDocument();
    if (reason === 'needs reauth') expect(screen.queryByRole('group', { name: 'Calendar permissions' })).not.toBeInTheDocument();
  });

  it("uses the same verified Calendar permissions and guarded upgrade action in native details", async () => {
    state.calendar = { connected: true, loaded: true, error: null, status: {
      connected: true, status: 'connected', access_level: 'read', scope_csv: 'https://www.googleapis.com/auth/calendar.events.readonly',
    } };
    let presentation: ConnectorsPanelPresentation | undefined;
    render(<ConnectorsPanel open activeConnector="calendar" {...callbacks} render={model => { presentation = model; return model.webBody; }} />);
    await screen.findByRole('group', { name: 'Calendar permissions' });
    const { result, rerender } = renderHook(({ owner }) => useNativeConnectors(presentation, owner, true), { initialProps: { owner: 'owner-a' } });
    const rows = result.current.pages.at(-1)!.sections.flatMap(section => section.rows);
    expect(rows.find(row => row.label === 'Read events')?.detail).toBe('Allowed');
    expect(rows.find(row => row.label === 'Create events')?.detail).toBe('Not enabled');
    const enable = rows.find(row => row.label === 'Enable calendar changes')!;
    const retired = result.current.rows.get(enable.id)!;
    rerender({ owner: 'replacement' });
    await act(async () => retired({ rowId: enable.id } as NativeDrawerChoice));
    expect(state.calendarStartNativeConnect).not.toHaveBeenCalled();
    expect(state.calendarStartConnect).not.toHaveBeenCalled();
  });

  it("keeps Calendar copy concise before and after connection", async () => {
    const view = render(panel());
    fireEvent.click(await screen.findByRole("button", { name: "Google Calendar" }));
    const calendar = await screen.findByRole("region", {
      name: "Calendar details",
    });

    expect(
      within(calendar).getByRole("heading", { name: "Google Calendar" }),
    ).toBeInTheDocument();
    expect(
      within(calendar).getByText("Schedule & availability"),
    ).toBeInTheDocument();
    expect(within(calendar).queryByText("Not connected")).not.toBeInTheDocument();
    expect(
      within(calendar).getByRole("button", { name: "Connect Google Calendar" }),
    ).toBeInTheDocument();
    expect(
      within(calendar).getByRole("button", { name: "Use another account" }),
    ).toBeInTheDocument();
    expect(
      within(calendar).queryByText("Private by default. Disconnect anytime."),
    ).not.toBeInTheDocument();

    state.calendar = {
      connected: false,
      loaded: true,
      error: null,
      status: { status: "needs_reauth" },
    };
    view.rerender(panel());

    expect(
      await within(calendar).findByText(
        "Reconnect to check your schedule.",
      ),
    ).toBeInTheDocument();
    expect(
      within(calendar).getByText("Reconnect needed · account details unavailable"),
    ).toBeInTheDocument();
    expect(
      within(calendar).getAllByRole("button", { name: "Reconnect Google Calendar" }).length,
    ).toBeGreaterThanOrEqual(1);

    state.calendar = {
      connected: true,
      loaded: true,
      error: null,
      status: { connected: true, status: "connected", access_level: "manage",
        scope_csv: "https://www.googleapis.com/auth/calendar.events" },
    };
    view.rerender(panel());

    expect(
      await within(calendar).findByText(
        "Schedule & availability · changes require approval",
      ),
    ).toBeInTheDocument();
    expect(within(calendar).getByText("Account details unavailable")).toBeInTheDocument();
    expect(
      within(calendar).getByRole("button", { name: "Disconnect Google Calendar" }),
    ).toBeInTheDocument();
    expect(
      within(calendar).getByRole("button", { name: "Add another account" }),
    ).toBeInTheDocument();
    expect(
      within(calendar).queryByText("Disconnect anytime."),
    ).not.toBeInTheDocument();

    state.calendar = {
      connected: true,
      loaded: true,
      error: null,
      status: { status: "connected", access_level: "read" },
    };
    view.rerender(panel());

    expect(
      await within(calendar).findByText(
        "Availability & schedule",
      ),
    ).toBeInTheDocument();
  });

  describe("disconnect state transitions", () => {
    const connectedCalendar = () => {
      state.calendar = { connected: true, loaded: true, error: null, status: { status: "connected" } };
    };
    const askAndConfirm = async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Disconnect Google Calendar" }));
      const dialog = await screen.findByRole("alertdialog", { name: "Disconnect Google Calendar?" });
      return within(dialog).getByRole("button", { name: "Disconnect" });
    };

    it("sends one disconnect for a double tap and shows the row pending in place", async () => {
      connectedCalendar();
      let settle!: (value: unknown) => void;
      state.calendarDisconnect.mockImplementation(() => new Promise((done) => { settle = done; }));
      render(panel());
      const confirm = await askAndConfirm();
      fireEvent.click(confirm);
      fireEvent.click(confirm);
      await waitFor(() => expect(state.calendarDisconnect).toHaveBeenCalledOnce());
      const connected = within(screen.getByRole("region", { name: "Connected" }));
      expect(connected.getByText("Disconnecting")).toBeInTheDocument();
      expect(connected.getByRole("button", { name: "Disconnect Google Calendar" })).toBeDisabled();
      await act(async () => settle({ connected: false, status: "disconnected" }));
      await waitFor(() => expect(connected.queryByText("Disconnecting")).not.toBeInTheDocument());
      expect(state.calendarDisconnect).toHaveBeenCalledOnce();
    });

    it("says a failed disconnect failed and lets the same row retry", async () => {
      connectedCalendar();
      state.calendarDisconnect
        .mockRejectedValueOnce(new Error("network"))
        .mockResolvedValueOnce({ connected: false, status: "disconnected" });
      render(panel());
      fireEvent.click(await askAndConfirm());
      const connected = within(screen.getByRole("region", { name: "Connected" }));
      expect(await connected.findByText("Couldn't disconnect. Try again.")).toBeInTheDocument();
      expect(connected.getByRole("button", { name: "Disconnect Google Calendar" })).toBeEnabled();
      fireEvent.click(await askAndConfirm());
      await waitFor(() => expect(state.calendarDisconnect).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(connected.queryByText("Couldn't disconnect. Try again.")).not.toBeInTheDocument());
      expect(state.calendarRefresh).toHaveBeenCalledOnce();
    });

    it("keeps a disconnected row where it was until the list is revisited", async () => {
      connectedCalendar();
      const view = render(panel());
      fireEvent.click(await askAndConfirm());
      await waitFor(() => expect(state.calendarRefresh).toHaveBeenCalledOnce());
      state.calendar = { connected: false, loaded: true, error: null, status: { status: "disconnected" } };
      view.rerender(panel());
      // Updated in place: same section, new action, no re-sort under the finger.
      const connected = within(screen.getByRole("region", { name: "Connected" }));
      expect(connected.getByRole("button", { name: "Connect Google Calendar" })).toBeInTheDocument();
      fireEvent.click(connected.getByRole("button", { name: "Google Calendar" }));
      fireEvent.click(await screen.findByRole("button", { name: "Back to connectors" }));
      const available = within(await screen.findByRole("region", { name: "Available" }));
      expect(available.getByRole("button", { name: "Connect Google Calendar" })).toBeInTheDocument();
    });

    it("asks on the native app with a sheet rather than a dialog", async () => {
      connectedCalendar();
      vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
      try {
        render(panel());
        fireEvent.click(await screen.findByRole("button", { name: "Disconnect Google Calendar" }));
        const sheet = await screen.findByTestId("connector-confirm-sheet");
        expect(within(sheet).getByText("Disconnect Google Calendar?")).toBeInTheDocument();
        expect(screen.queryByTestId("connector-confirm-dialog")).not.toBeInTheDocument();
        fireEvent.click(within(sheet).getByRole("button", { name: "Disconnect" }));
        await waitFor(() => expect(state.calendarDisconnect).toHaveBeenCalledOnce());
      } finally {
        vi.mocked(Capacitor.isNativePlatform).mockRestore();
      }
    });
  });

  it("does not claim an unchecked Calendar connection is manageable", async () => {
    state.calendar = { connected: false, loaded: true, error: "Status unavailable", status: { status: "disconnected" } };
    render(panel());
    fireEvent.click(await screen.findByRole("button", { name: "Google Calendar" }));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(state.calendarRefresh).toHaveBeenCalledOnce();
    expect(state.push).not.toHaveBeenCalled();
  });

  it("retains one connector owner across body replacement and rejects retired presentation actions", async () => {
    let shown: ConnectorsPanelPresentation | null = null;
    let showWeb = false;
    const present = (model: ConnectorsPanelPresentation) => {
      shown = model;
      return showWeb ? model.webBody : <div data-testid="replacement-body" />;
    };
    const latest = () => {
      if (!shown) throw new Error("Presentation not ready");
      return shown;
    };
    const entry = (model: ConnectorsPanelPresentation, id: string) =>
      model.catalog.groups.flatMap(group => group.entries).find(item => item.id === id)!;
    const renderPanel = () => <ConnectorsPanel open {...callbacks} render={present} />;
    const view = render(renderPanel());
    await waitFor(() => expect(latest().catalog.status).toBe("ready"));
    expect(screen.queryByText("Gmail")).not.toBeInTheDocument();
    const first = latest();
    act(() => entry(first, "gmail").onOpen?.());
    await waitFor(() => expect(latest().selectedConnector?.id).toBe("gmail"));
    expect(latest().detail).toMatchObject({ kind: "gmail", status: "Not connected", connected: false, sendAllowed: false, draftsAllowed: false });
    const originalMail = latest().detail;
    // A retired list cannot change the current detail or start another read.
    await act(async () => {
      entry(first, "calendar").onOpen?.();
      await first.catalog.retry();
    });
    expect(latest().selectedConnector?.id).toBe("gmail");
    expect(state.overview).toHaveBeenCalledTimes(1);
    showWeb = true;
    view.rerender(renderPanel());
    expect(await screen.findByRole("region", { name: "Gmail" })).toBeInTheDocument();
    expect(state.overview).toHaveBeenCalledTimes(1);
    const retired = latest();
    act(() => { if (originalMail?.kind === "gmail") originalMail.connect?.run(); });
    expect(state.gmailStartConnect).not.toHaveBeenCalled();
    view.unmount();
    await act(async () => { await retired.catalog.retry(); if (retired.detail?.kind === "gmail") retired.detail.connect?.run(); });
    expect(state.overview).toHaveBeenCalledTimes(1);
    expect(state.gmailStartConnect).not.toHaveBeenCalled();
  });

  it("admits the retained Profile link editor and revokes it immediately on live vault lock", async () => {
    let shown: ConnectorsPanelPresentation | undefined;
    render(<ConnectorsPanel open surface="profile" activeConnector="instagram" {...callbacks}
      render={model => { shown = model; return <div />; }} />);
    await waitFor(() => expect(shown?.detail?.kind).toBe("social"));
    const detail = shown?.detail;
    if (detail?.kind !== "social") throw new Error("Social detail not admitted");
    expect(detail.current()).toBe(true);
    const revision = detail.inputRevision();
    expect(detail.changeLink("https://www.instagram.com/synthetic/", revision)).toBe(true);
    // The platform getters change before a React rerender or effect cleanup.
    state.token = null;
    expect(detail.current()).toBe(false);
    expect(detail.changeLink("https://www.instagram.com/retired/", revision + 1)).toBe(false);
    expect(state.startOAuthConnect).not.toHaveBeenCalled();
  });

  it("rejects a delayed catalog after same-owner token rotation", async () => {
    let finish!: (value: ReturnType<typeof overview>) => void;
    state.overview.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const view = render(panel());
    await waitFor(() => expect(state.overview).toHaveBeenCalledTimes(1));
    state.token = "rotated-synthetic-token";
    view.rerender(panel());
    await waitFor(() => expect(state.overview).toHaveBeenCalledTimes(2));
    await act(async () => finish(overview([catalogItem])));
    expect(screen.queryByText("Example Docs")).not.toBeInTheDocument();
    expect(state.overview).toHaveBeenLastCalledWith("rotated-synthetic-token");
  });

  it("rejects a prior panel session's response after close and reopen", async () => {
    let finish!: (value: ReturnType<typeof overview>) => void;
    state.overview.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const view = render(panel(false));
    expect(state.overview).not.toHaveBeenCalled();
    view.rerender(panel());
    await waitFor(() => expect(state.overview).toHaveBeenCalledTimes(1));
    view.rerender(panel(false));
    view.rerender(panel());
    await waitFor(() => expect(state.overview).toHaveBeenCalledTimes(2));
    await act(async () => finish(overview([catalogItem])));
    expect(screen.queryByText("Example Docs")).not.toBeInTheDocument();
  });

  it("discards an old owner's delayed catalog", async () => {
    let finish!: (value: ReturnType<typeof overview>) => void;
    state.overview.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const view = render(panel());
    await waitFor(() => expect(state.overview).toHaveBeenCalledTimes(1));
    state.user.uid = "owner-b";
        publishValidatedAuthSessionPrincipal({ firebaseUid: "owner-b", ownerId: "owner-b", accountGeneration: 0 });
    state.token = "other-synthetic-token";
    view.rerender(panel());
    await act(async () => finish(overview([catalogItem])));
    expect(screen.queryByText("Example Docs")).not.toBeInTheDocument();
  });

  it("hides protected catalog immediately on vault lock", async () => {
    state.overview.mockResolvedValue(overview([catalogItem]));
    const view = render(panel());
    await screen.findByText("Example Docs");
    state.token = null;
    view.rerender(panel());
    expect(screen.queryByText("Example Docs")).not.toBeInTheDocument();
    expect(screen.getByText("Unlock your vault to manage connectors.")).toBeInTheDocument();
  });

  describe("Calendar connects in place", () => {
    const ATTEMPT_KEY = "one_google_oauth_popup_attempt_v1";
    const SETTLEMENT_KEY = "one_google_oauth_popup_settlement_v1";
    type FakeWindow = Window & { close: ReturnType<typeof vi.fn>; location: { replace: ReturnType<typeof vi.fn> } };
    const fakeWindow = () => {
      const store = new Map<string, string>();
      return {
        closed: false,
        close: vi.fn(),
        focus: vi.fn(),
        document: { title: "" },
        location: { replace: vi.fn() },
        sessionStorage: {
          setItem: (key: string, value: string) => void store.set(key, value),
          getItem: (key: string) => store.get(key) ?? null,
          removeItem: (key: string) => void store.delete(key),
        },
      } as unknown as FakeWindow;
    };
    const attemptOf = (target: Window) =>
      JSON.parse(target.sessionStorage.getItem(ATTEMPT_KEY) || "null") as { attemptId: string; service: string } | null;
    const settlement = (attemptId: string, outcome = "succeeded") => ({
      schemaVersion: 1,
      type: "google_oauth_settlement",
      attemptId,
      service: "calendar",
      outcome,
    });
    const post = (data: unknown, source: unknown, origin = window.location.origin) =>
      act(async () => {
        window.dispatchEvent(new MessageEvent("message", { data, origin, source: source as Window }));
      });
    const openCalendar = async () => {
      render(<ConnectorsPanel open initialConnector={null} {...callbacks} />);
      fireEvent.click(await screen.findByRole("button", { name: "Connect Google Calendar" }));
    };
    afterEach(() => {
      vi.restoreAllMocks();
      window.localStorage.clear();
    });

    it("opens a sized popup synchronously and settles only the exact popup attempt", async () => {
      const popup = fakeWindow();
      const open = vi.spyOn(window, "open").mockReturnValue(popup);
      await openCalendar();
      // Opened inside the click, before any awaited work.
      expect(open).toHaveBeenCalledExactlyOnceWith(
        "about:blank",
        "hushh-google-oauth",
        expect.stringContaining("popup=yes"),
      );
      await waitFor(() =>
        expect(popup.location.replace).toHaveBeenCalledExactlyOnceWith(
          "https://accounts.google.com/o/oauth2/v2/auth?synthetic=calendar&redirect_uri=http%3A%2F%2Flocalhost%2Fone%2Fprofile%2Fgoogle%2Foauth%2Freturn",
        ),
      );
      expect(state.calendarStartConnect).toHaveBeenCalledExactlyOnceWith({
        idToken: "synthetic-firebase-token",
        userId: "owner-a",
        accessLevel: "manage",
        loginHint: "login@example.invalid",
        includeMeetingFiles: true,
        includeMailAccess: true,
      });
      expect(await screen.findByText("Finish signing in with Google in the window that opened.")).toBeInTheDocument();
      const attempt = attemptOf(popup);
      expect(attempt?.service).toBe("calendar");
      // The attempt marker in the popup carries no OAuth state or credentials.
      expect(popup.sessionStorage.getItem(ATTEMPT_KEY)).not.toContain("synthetic=calendar");

      expect(state.calendarStatus).toHaveBeenCalledOnce();
      state.calendarStatus.mockClear();

      // Negative controls: none of these may settle the attempt.
      await post(settlement(attempt!.attemptId), popup, "https://attacker.invalid");
      await post(settlement(attempt!.attemptId), window);
      await post(settlement("another-valid-attempt"), popup);
      await post({ ...settlement(attempt!.attemptId), service: "gmail_send" }, popup);
      await post({ ...settlement(attempt!.attemptId), type: "drive_oauth_settlement" }, popup);
      expect(state.calendarStatus).not.toHaveBeenCalled();
      expect(popup.close).not.toHaveBeenCalled();

      state.calendarStatus.mockResolvedValue({ configured: true, connected: true, status: "connected", access_level: "manage", calendar_list_access: true });
      await post(settlement(attempt!.attemptId), popup);
      expect(await screen.findByText("Google Calendar connected.")).toBeInTheDocument();
      expect(state.calendarStatus).toHaveBeenCalledOnce();
      expect(state.calendarRefresh).toHaveBeenCalledOnce();
      expect(popup.close).toHaveBeenCalled();
      // The drawer never left: no route change, no back navigation.
      expect(state.push).not.toHaveBeenCalled();
      expect(callbacks.onBack).not.toHaveBeenCalled();
      expect(screen.getByRole("region", { name: "Calendar details" })).toBeInTheDocument();

      // A late duplicate after settlement is ignored.
      await post(settlement(attempt!.attemptId), popup);
      expect(state.calendarStatus).toHaveBeenCalledOnce();
    });

    it("reports server truth, not the settlement, when the callback claims success", async () => {
      const popup = fakeWindow();
      vi.spyOn(window, "open").mockReturnValue(popup);
      await openCalendar();
      await waitFor(() => expect(popup.location.replace).toHaveBeenCalled());
      await post(settlement(attemptOf(popup)!.attemptId), popup);
      await waitFor(() => expect(screen.getByRole("button", { name: "Connect Google Calendar" })).toBeEnabled());
      expect(screen.queryByText("Not connected", { exact: true })).not.toBeInTheDocument();
      expect(screen.queryByText("Calendar not connected.")).not.toBeInTheDocument();
      expect(screen.queryByText("Google Calendar connected.")).not.toBeInTheDocument();
    });

    it("falls back to a new tab and settles through the storage event when the opener is severed", async () => {
      const tab = fakeWindow();
      const open = vi.spyOn(window, "open").mockImplementation(
        (_url?: string | URL, _target?: string, features?: string) => (features ? null : tab),
      );
      await openCalendar();
      expect(open).toHaveBeenCalledTimes(2);
      expect(open).toHaveBeenLastCalledWith("about:blank", "_blank", undefined);
      await waitFor(() => expect(tab.location.replace).toHaveBeenCalled());
      const attempt = attemptOf(tab)!;
      state.calendarStatus.mockResolvedValue({ configured: true, connected: true, status: "connected", access_level: "manage", calendar_list_access: true });
      // Google's opener policy can null window.opener; the callback's
      // same-origin storage write is then the only signal.
      await act(async () => {
        window.dispatchEvent(new StorageEvent("storage", {
          key: SETTLEMENT_KEY,
          newValue: JSON.stringify({ ...settlement(attempt.attemptId), sentAt: Date.now() }),
        }));
      });
      expect(await screen.findByText("Google Calendar connected.")).toBeInTheDocument();
      expect(state.push).not.toHaveBeenCalled();
    });

    it("stays in place without navigating when both popup and tab are refused", async () => {
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      const before = window.location.href;
      await openCalendar();
      expect(open).toHaveBeenCalledTimes(2);
      expect(await screen.findByText("Allow pop-ups for One, then try again. Your chat and draft stay here.")).toBeInTheDocument();
      expect(state.calendarStartConnect).not.toHaveBeenCalled();
      expect(state.push).not.toHaveBeenCalled();
      expect(window.location.href).toBe(before);
    });

    it("cancelling sign-in shows a quiet not-connected state and ignores the late callback", async () => {
      const popup = fakeWindow();
      vi.spyOn(window, "open").mockReturnValue(popup);
      await openCalendar();
      await waitFor(() => expect(popup.location.replace).toHaveBeenCalled());
      expect(state.calendarStatus).toHaveBeenCalledOnce();
      state.calendarStatus.mockClear();
      const attempt = attemptOf(popup)!;
      fireEvent.click(screen.getByRole("button", { name: "Cancel sign-in" }));
      await waitFor(() => expect(screen.getByRole("button", { name: "Connect Google Calendar" })).toBeEnabled());
      expect(screen.queryByText("Not connected", { exact: true })).not.toBeInTheDocument();
      expect(screen.queryByText("Calendar not connected.")).not.toBeInTheDocument();
      expect(popup.close).toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "Cancel sign-in" })).not.toBeInTheDocument();
      await post(settlement(attempt.attemptId), popup);
      expect(state.calendarStatus).not.toHaveBeenCalled();
      expect(screen.queryByText(/could not/i)).not.toBeInTheDocument();
    });

    it("keeps Mail in place with the same guidance when popup and tab are refused", async () => {
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      const before = window.location.href;
      render(<ConnectorsPanel open initialConnector={null} {...callbacks} />);
      fireEvent.click(await screen.findByRole("button", { name: "Connect Gmail" }));
      expect(await screen.findByText("Allow pop-ups for One, then try again. Your chat and draft stay here.")).toBeInTheDocument();
      expect(open).toHaveBeenCalledTimes(2);
      expect(state.push).not.toHaveBeenCalled();
      expect(window.location.href).toBe(before);
    });

    it("uses the native Google sheet on device without opening a window", async () => {
      vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
      const open = vi.spyOn(window, "open");
      state.calendarStartNativeConnect.mockResolvedValue({ configured: true, server_client_id: "native-client", service: "calendar", access_level: "manage", include_calendar_list: true, include_meeting_files: true, state: "signed-state" });
      state.connectCalendar.mockResolvedValue({ serverAuthCode: "synthetic-auth-code" });
      state.calendarCompleteNativeConnect.mockResolvedValue({ connected: true, status: "connected", access_level: "manage", calendar_list_access: true });
      state.calendarStatus.mockResolvedValue({ configured: true, connected: true, status: "connected", access_level: "manage", calendar_list_access: true });
      await openCalendar();
      expect(await screen.findByText("Google Calendar connected.")).toBeInTheDocument();
      expect(open).not.toHaveBeenCalled();
      expect(state.connectCalendar).toHaveBeenCalledExactlyOnceWith({
        serverClientId: "native-client",
        accessLevel: "manage",
        includeCalendarList: true,
        includeMeetingFiles: true,
        loginHint: "login@example.invalid",
      });
      expect(state.calendarCompleteNativeConnect).toHaveBeenCalledExactlyOnceWith({
        idToken: "synthetic-firebase-token",
        userId: "owner-a",
        accessLevel: "manage",
        serverAuthCode: "synthetic-auth-code",
        state: "signed-state",
      });
      expect(state.push).not.toHaveBeenCalled();
    });

    it("treats a dismissed native sheet as quietly not connected", async () => {
      vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
      state.calendarStartNativeConnect.mockResolvedValue({ configured: true, server_client_id: "native-client", service: "calendar", access_level: "read", state: "signed-state" });
      state.connectCalendar.mockRejectedValue(Object.assign(new Error("cancelled"), { code: "USER_CANCELLED" }));
      await openCalendar();
      await waitFor(() => expect(screen.getByRole("button", { name: "Connect Google Calendar" })).toBeEnabled());
      expect(screen.queryByText("Not connected", { exact: true })).not.toBeInTheDocument();
      expect(screen.queryByText("Calendar not connected.")).not.toBeInTheDocument();
      expect(state.calendarCompleteNativeConnect).not.toHaveBeenCalled();
    });
  });

  describe("live Drive background preparation", () => {
    const liveDrive = (profile: "live" | "selected" = "live") => ({
      connectors: [
        {
          connectorId: "google_drive",
          displayName: "Google Drive",
          description: "Drive",
          authStyle: "oauth",
          profile,
          status: "connected",
          available: true,
        },
      ],
      features: {
        connections_panel_v2: true,
        google_drive_connection: true,
        google_drive_live: true,
      },
    });
    const openDrive = async () => {
      const view = render(panel());
      // The row moves from Available to Connected once the overview arrives;
      // click the connected row, not the detached pre-overview one.
      await screen.findByRole("button", { name: "Disconnect Google Drive" });
      fireEvent.click(screen.getByRole("button", { name: "Google Drive" }));
      return view;
    };

    it("explains request sharing before starting full Drive access with packages off", async () => {
      state.overview.mockResolvedValue({
        ...liveDrive(),
        connectors: [{ ...liveDrive().connectors[0], status: "not_connected" }],
      });
      render(panel());
      fireEvent.click(await screen.findByRole("button", { name: "Review Google Drive access" }));
      expect(state.startOAuthConnect).not.toHaveBeenCalled();
      const drive = screen.getByRole("region", { name: "Google Drive" });
      const disclosure = within(drive).getByText("Full Drive access lets One find and share matching files for approved document requests. You can turn background access off anytime.");
      expect(disclosure).toBeVisible();
      const connect = within(drive).getByRole("button", { name: "Connect Google Drive" });
      expect(connect).toBeEnabled();
      expect(disclosure.compareDocumentPosition(connect) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it("shows default-on background Drive access and lets its owner turn it off and on", async () => {
      state.overview.mockResolvedValue(liveDrive());
      await openDrive();
      const toggle = await screen.findByRole("switch", { name: "Background Drive access" });
      expect(toggle).toHaveAttribute("aria-checked", "true");
      expect(screen.getByText("Agent One works while you’re away.")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Retry Google Drive" })).not.toBeInTheDocument();
      expect(screen.getByText("Sharing and approval")).toBeInTheDocument();
      expect(screen.getByText(/Sharing a file requires your approval\. One inspects matching Drive files on demand/)).toBeInTheDocument();
      expect(state.liveBackground).toHaveBeenCalledWith("synthetic-owner-token");
      fireEvent.click(toggle);
      await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "false"));
      expect(state.setLiveBackground).toHaveBeenLastCalledWith("synthetic-owner-token", false);
      expect(screen.getByText("Paused while you’re away.")).toBeInTheDocument();
      expect(await screen.findByText("Background Drive access is off.")).toBeInTheDocument();
      fireEvent.click(toggle);
      await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
      expect(state.setLiveBackground).toHaveBeenLastCalledWith("synthetic-owner-token", true);
    });

    it("reads a saved off choice after reopening Connections", async () => {
      state.overview.mockResolvedValue(liveDrive());
      state.liveBackground.mockResolvedValue(false);
      const view = await openDrive();
      expect(await screen.findByRole("switch", { name: "Background Drive access" })).toHaveAttribute("aria-checked", "false");
      view.unmount();
      await openDrive();
      expect(await screen.findByRole("switch", { name: "Background Drive access" })).toHaveAttribute("aria-checked", "false");
      expect(state.setLiveBackground).not.toHaveBeenCalled();
    });

    it("keeps the confirmed setting on when turning it off fails", async () => {
      state.overview.mockResolvedValue(liveDrive());
      state.setLiveBackground.mockRejectedValue(new Error("synthetic failure"));
      await openDrive();
      const toggle = await screen.findByRole("switch", { name: "Background Drive access" });
      await waitFor(() => expect(toggle).toBeEnabled());
      fireEvent.click(toggle);
      expect(
        await screen.findByText(
          "Google Drive could not finish this action. Check the connection and try again.",
        ),
      ).toBeInTheDocument();
      expect(toggle).toHaveAttribute("aria-checked", "true");
    });

    /** The caption under "Background Drive access", read from the row itself. */
    const backgroundCaption = () =>
      screen
        .getByText("Background Drive access", { selector: '[data-slot="settings-row-title"]' })
        .closest("[data-row-layout]")
        ?.querySelector('[data-slot="settings-row-description"]')?.textContent;

    it.each(["same", "reopen", "renew"] as const)("retains the pending setting and reconciles its saved state (%s)", async (mode) => {
      const rebind = mode !== "same";
      state.overview.mockResolvedValue(liveDrive());
      state.liveBackground.mockResolvedValue(!rebind);
      let finish!: (enabled: boolean) => void;
      state.setLiveBackground.mockReturnValueOnce(new Promise<boolean>((resolve) => { finish = resolve; }));
      const view = await openDrive();
      const toggle = await screen.findByRole("switch", { name: "Background Drive access" });
      await waitFor(() => expect(toggle).toBeEnabled());
      fireEvent.click(toggle);
      await waitFor(() => expect(backgroundCaption()).toBe("Saving"));
      expect(toggle).toHaveAttribute("aria-checked", String(!rebind));
      if (rebind) {
        if (mode === "reopen") view.rerender(<ConnectorsPanel open={false} initialConnector="google_drive" {...callbacks} />);
        else { advanceVaultSessionEpoch(); state.token = "renewed-owner-token"; }
        view.rerender(<ConnectorsPanel open initialConnector="google_drive" {...callbacks} />);
        await waitFor(() => expect(backgroundCaption()).toBe("Saving"));
        expect(screen.queryByRole("switch", { name: "Background Drive access" })).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Disconnect Google Drive" })).toBeDisabled();
      }
      state.liveBackground.mockResolvedValue(rebind);
      await act(async () => finish(rebind));
      await waitFor(() => expect(screen.getByRole("switch", { name: "Background Drive access" })).toHaveAttribute("aria-checked", String(rebind)));
      expect(backgroundCaption()).toBe(rebind ? "Agent One works while you’re away." : "Paused while you’re away.");
      expect(state.setLiveBackground).toHaveBeenCalledTimes(1);
      if (rebind) expect(state.liveBackground.mock.calls.length).toBeGreaterThan(1);
      if (mode === "renew") expect(state.liveBackground).toHaveBeenLastCalledWith("renewed-owner-token");
    });

    it.each([
      { was: "on", saved: true, text: "Couldn’t turn off. Try again." },
      { was: "off", saved: false, text: "Couldn’t turn on. Try again." },
    ])("leaves the switch $was and says so in the row when the change fails", async ({ saved, text }) => {
      state.overview.mockResolvedValue(liveDrive());
      state.liveBackground.mockResolvedValue(saved);
      state.setLiveBackground.mockRejectedValueOnce(new Error("synthetic failure"));
      await openDrive();
      const toggle = await screen.findByRole("switch", { name: "Background Drive access" });
      await waitFor(() => expect(toggle).toBeEnabled());
      fireEvent.click(toggle);
      await waitFor(() => expect(backgroundCaption()).toBe(text));
      expect(toggle).toHaveAttribute("aria-checked", String(saved));
      expect(toggle).toBeEnabled();
      // Trying again and succeeding replaces the failure with the saved state.
      fireEvent.click(toggle);
      await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", String(!saved)));
      expect(backgroundCaption()).toBe(saved ? "Paused while you’re away." : "Agent One works while you’re away.");
    });

    it("shows an unknown state and offers retry when the current setting cannot be read", async () => {
      state.overview.mockResolvedValue(liveDrive());
      state.liveBackground.mockRejectedValue(new Error("synthetic failure"));
      await openDrive();
      await waitFor(() => expect(state.liveBackground).toHaveBeenCalled());
      expect(await screen.findByRole("button", { name: "Retry setting" })).toBeEnabled();
      expect(screen.queryByRole("switch", { name: "Background Drive access" })).not.toBeInTheDocument();
      state.liveBackground.mockResolvedValue(true);
      fireEvent.click(screen.getByRole("button", { name: "Retry setting" }));
      expect(await screen.findByRole("switch", { name: "Background Drive access" })).toHaveAttribute("aria-checked", "true");
      expect(state.setLiveBackground).not.toHaveBeenCalled();
    });

    it("does not show a stale connected status after a failed refresh", async () => {
      state.overview.mockResolvedValue(liveDrive());
      const view = render(<ConnectorsPanel open initialConnector="google_drive" {...callbacks} />);
      const drive = await screen.findByRole("region", { name: "Google Drive" });
      await within(drive).findByText("Connected");
      state.overview.mockRejectedValue(new Error("synthetic unavailable"));
      state.token = "renewed-owner-token";
      view.rerender(<ConnectorsPanel open initialConnector="google_drive" {...callbacks} />);
      expect(await within(drive).findByText("Connection status unavailable")).toBeInTheDocument();
      expect(within(drive).queryByText("Connected")).not.toBeInTheDocument();
    });

    it("offers no background toggle for selected-file access", async () => {
      state.overview.mockResolvedValue(liveDrive("selected"));
      await openDrive();
      await waitFor(() => expect(state.overview).toHaveBeenCalled());
      expect(await screen.findByRole("button", { name: "Enable full Drive access" })).toBeInTheDocument();
      expect(screen.queryByRole("switch", { name: "Background Drive access" })).not.toBeInTheDocument();
      expect(state.liveBackground).not.toHaveBeenCalled();
    });

    it("renders the subtle Google Apps clearance disclaimer only on Production while keeping connect actions enabled", async () => {
      try {
        vi.stubEnv("NEXT_PUBLIC_APP_ENV", "production");
        const view = render(<ConnectorsPanel open {...callbacks} />);
        expect(await screen.findByTestId("connector-google-clearance-note")).toHaveTextContent(
          "Google Apps (Gmail, Calendar, Drive) are undergoing Google clearance; public sign-in may be limited.",
        );
        view.unmount();

        vi.stubEnv("NEXT_PUBLIC_APP_ENV", "uat");
        render(<ConnectorsPanel open {...callbacks} />);
        await waitFor(() => expect(state.overview).toHaveBeenCalled());
        await screen.findByText("Google Drive");
        expect(screen.queryByTestId("connector-google-clearance-note")).not.toBeInTheDocument();
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  describe("Plaid live amounts and scope projection", () => {
    it("displays live bank balances, projected Financial Summary and Investment Portfolio scopes, and Refresh live + Add bank controls", async () => {
      state.overview.mockResolvedValue(overview([]));
      state.financial = {
        loading: false,
        error: null,
        data: {
          data: {
            connections_v1: {
              item_1: {
                item_id: "item_1",
                institution_name: "First Platypus Bank",
                status: "active",
                last_refreshed_at: "2026-11-19T12:00:00Z",
              },
            },
            accounts_v1: {
              "item_1:chk": {
                account_id: "chk",
                item_id: "item_1",
                type: "depository",
                balances: { current: 50000, available: 50000, limit: null, iso_currency_code: "USD" },
                duplicate_of: null,
              },
              "item_1:inv": {
                account_id: "inv",
                item_id: "item_1",
                type: "investment",
                balances: { current: 65000, available: null, limit: null, iso_currency_code: "USD" },
                duplicate_of: null,
              },
            },
            holdings_v1: {
              "inv:sec_aapl": {
                item_id: "item_1",
                account_id: "inv",
                security_id: "sec_aapl",
                quantity: 100,
                institution_price: 250,
                institution_price_as_of: null,
                institution_value: 25000,
                cost_basis: 18000,
                iso_currency_code: "USD",
              },
            },
            securities_v1: {
              sec_aapl: {
                security_id: "sec_aapl",
                ticker: "AAPL",
                name: "Apple Inc.",
                type: "equity",
                subtype: "common stock",
                cusip: "037833100",
                is_cash_equivalent: false,
                close_price: 250,
                sector: "Technology",
                industry: "Consumer Electronics",
              },
            },
            derived_v1: {
              schema: "plaid-derived-v1",
              net_worth: { value: 115000 },
              liquid_cash: { value: 50000 },
              investable_assets: { value: 65000 },
            },
            summary: {
              schema: "plaid-summary-v1",
              net_worth_band: "$100k-$250k",
            },
          },
        },
      };

      render(<ConnectorsPanel open initialConnector="plaid" {...callbacks} />);
      const region = await screen.findByRole("region", { name: "Plaid connection details" });
      expect(within(region).getByText("First Platypus Bank")).toBeInTheDocument();
      expect(within(region).getByText("Connected · 2 accounts · $115,000")).toBeInTheDocument();
      const summaryBox = within(region).getByTestId("plaid-live-projection-summary");
      expect(summaryBox).toHaveTextContent("Net worth $115,000 · Liquid cash $50,000 · Investable $65,000");
      expect(summaryBox).toHaveTextContent("Shareable scopes: Financial Summary ($100k-$250k) · Investment Portfolio ($25,000)");
      expect(within(region).getByRole("button", { name: "Refresh live" })).toBeEnabled();
      expect(within(region).getByRole("button", { name: "Add bank" })).toBeEnabled();
    });

    it("renders uniform Connect actions for Plaid, Stripe, and live Google Drive without Discovery pending jargon", async () => {
      state.financial = { loading: false, error: null, data: { data: {} } };
      state.overview.mockResolvedValue({
        connectors: [
          {
            connectorId: "google_drive",
            displayName: "Drive",
            description: "Full Google Drive",
            authStyle: "oauth",
            status: "not_connected",
            profile: "live",
            available: true,
          },
          {
            connectorId: "stripe",
            displayName: "Stripe",
            description: "Stripe payments and MCP tools",
            authStyle: "oauth",
            status: "not_connected",
            available: false,
            catalogCard: true,
            catalogState: "discovery_pending",
            stripeReadiness: {
              toolingConnected: false,
              accountVerified: false,
              environmentVerified: false,
              accountToolsAvailable: false,
              capability: "documentation_only",
              nextStep: "authenticated_account_contract_required",
              managementPath: "/one/profile/connectors",
              verificationState: "unsupported",
            },
          },
        ],
        features: {
          connections_panel_v2: true,
          google_drive_connection: true,
          google_drive_live: true,
        },
      });
      render(panel());
      const gmailConnect = await screen.findByRole("button", { name: "Connect Gmail" });
      const driveConnect = screen.getByRole("button", { name: "Review Google Drive access" });
      const calendarConnect = screen.getByRole("button", { name: "Connect Google Calendar" });
      const plaidConnect = screen.getByRole("button", { name: "Connect Plaid" });
      const stripeConnect = screen.getByRole("button", { name: "Connect Stripe" });
      for (const button of [gmailConnect, driveConnect, calendarConnect, plaidConnect, stripeConnect]) {
        expect(button).toHaveTextContent("Connect");
        expect(button).toBeEnabled();
      }
      expect(screen.queryByText("Discovery pending")).not.toBeInTheDocument();
      fireEvent.click(stripeConnect);
      expect(await screen.findByRole("region", { name: "Stripe details" })).toBeInTheDocument();
    });
  });
});
