import { mocks } from "../fixtures/calendar-agent-page";
import * as connections from "@/lib/services/private-google-connections";
import { calendarAccountHash } from "@/lib/google/google-oauth-popup";
import { knownConnectorCustody } from "@/lib/one/connector-custody";
import { advanceVaultSessionEpoch, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as calendarPresentation from "@/components/calendar/native-calendar-workspace";
import { CalendarAgentPage } from "@/components/calendar/calendar-agent-page";
import { useOneConversationSession } from "@/lib/agent/one-conversation-session";
import nativeRoutes from "@/native-route-inventory.json";
import { GoogleCalendarError } from "@/lib/services/google-calendar-transport";

vi.mock("@/components/vault/vault-unlock-dialog", () => ({
  VaultUnlockDialog: ({ open, title, onOpenChange, onSuccess }: {
    open: boolean; title: string; onOpenChange: (open: boolean) => void; onSuccess: () => void;
  }) => open ? <div role="dialog" aria-label={title}>
    <button onClick={() => onOpenChange(false)}>Cancel unlock</button>
    <button onClick={() => onSuccess()}>Finish unlock</button>
  </div> : null,
}));

const verifiedPrimary = {
  configured: true, connected: true, status: "connected", access_level: "manage",
  calendar_list_access: true, scope_csv: "",
};

describe("CalendarAgentPage", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    mocks.native = false;
    mocks.authLoading = false;
    mocks.ownerId = "calendar-user";
    publishValidatedAuthSessionPrincipal({ firebaseUid: "calendar-user", ownerId: "calendar-user", accountGeneration: 0 });
    mocks.getPersonalAgentStatus.mockResolvedValue({ hostingMode: "hussh_pods", deploymentTarget: "ace", state: "active", testHubExchangeSeam: true });
    mocks.popupAttempt = "";
    mocks.vaultOwnerToken = null;
    mocks.attendance = null;
    useOneConversationSession.getState().clearSession();
    mocks.getIdToken.mockResolvedValue("firebase-token");
    // Settling a consent window brings this page forward; jsdom does not implement focus.
    vi.spyOn(window, "focus").mockImplementation(() => undefined);
    vi.spyOn(window, "open").mockImplementation(
      () =>
        (mocks.popup = ({
          close: vi.fn(),
          document: { title: "" },
          focus: vi.fn(),
          location: { replace: vi.fn() },
          sessionStorage: {
            setItem: vi.fn((_key: string, value: string) => {
              mocks.popupAttempt = value;
            }),
            getItem: vi.fn(() => mocks.popupAttempt || null),
          },
        }) as unknown as Window),
    );
  });

  const waitForConnectButton = async () => {
    const button = await screen.findByRole("button", { name: "Connect your calendar" });
    await waitFor(() => expect(button).toBeEnabled());
    return button;
  };

  const waitForConsentWindow = () =>
    waitFor(() =>
      expect(
        (mocks.popup as unknown as { location: { replace: ReturnType<typeof vi.fn> } })
          .location.replace,
      ).toHaveBeenCalled(),
    );

  it("requests Calendar and optional meeting files in one first connection", async () => {
    mocks.status.mockResolvedValue({
      configured: true,
      connected: false,
      status: "disconnected",
      scope_csv: "",
    });
    mocks.startConnect.mockRejectedValue(new Error("stop after request"));

    render(<CalendarAgentPage />);

    const connect = await waitForConnectButton();
    fireEvent.click(connect);

    await waitFor(() =>
      expect(mocks.startConnect).toHaveBeenCalledWith({
        idToken: "firebase-token",
        userId: "calendar-user",
        accessLevel: "manage",
        includeMeetingFiles: true,
        includeMailAccess: true,
      }),
    );
    expect(screen.queryByRole("button", { name: "Enable scheduling" })).toBeNull();
  });

  it.each(["workspace", "onboarding"] as const)("requires a new gesture after private Calendar unlock in %s", async journeyVariant => {
    mocks.native = journeyVariant === "onboarding";
    mocks.status.mockResolvedValue({ configured: true, connected: false, status: "disconnected", private_agent_required: true });
    mocks.privateConnect.mockResolvedValue({ ok: false, code: "SIGN_IN_CANCELLED" });
    render(<CalendarAgentPage journeyVariant={journeyVariant} />);
    const connect = await waitForConnectButton();
    fireEvent.click(connect);
    expect(window.open).not.toHaveBeenCalled();
    expect(mocks.captureAttempt).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Unlock vault" })).toBeVisible();
    fireEvent.click(screen.getByText("Cancel unlock"));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(connect);
    mocks.vaultOwnerToken = "renewed-owner-capability";
    fireEvent.click(screen.getByText("Finish unlock"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(window.open).not.toHaveBeenCalled();
    expect(mocks.startConnect).not.toHaveBeenCalled();
    expect(mocks.startNativeConnect).not.toHaveBeenCalled();
    expect(mocks.privateConnect).not.toHaveBeenCalled();
    expect(mocks.captureAttempt).not.toHaveBeenCalled();
    fireEvent.click(connect);
    await waitFor(() => expect(mocks.privateConnect).toHaveBeenCalledExactlyOnceWith("calendar",
      expect.objectContaining({ vaultOwnerCapability: "renewed-owner-capability", includeCalendarList: true })));
  });

  it("checks unresolved private custody before a popup and retires unlock on owner change", async () => {
    mocks.getPersonalAgentStatus.mockResolvedValue({ hostingMode: "byoc" });
    mocks.status.mockResolvedValue({ ...verifiedPrimary, access_level: "read" });
    const view = render(<CalendarAgentPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Review Calendar scheduling" }));
    expect(await screen.findByRole("dialog", { name: "Unlock vault" })).toBeVisible();
    mocks.ownerId = "other-owner";
    view.rerender(<CalendarAgentPage />);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.captureAttempt).not.toHaveBeenCalled();
    expect(window.open).not.toHaveBeenCalled();
    expect(mocks.privateConnect).not.toHaveBeenCalled();
  });

  it("ignores a late custody answer after the vault session changes", async () => {
    // Pass the fixture's Shared-only seam and defer the actual hosting read.
    let finish!: (value: unknown) => void;
    mocks.getPersonalAgentStatus.mockResolvedValueOnce({ hostingMode: "byoc" })
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    mocks.status.mockResolvedValue({ configured: true, connected: false, status: "disconnected" });
    render(<CalendarAgentPage />);
    const connect = await waitForConnectButton();
    fireEvent.click(connect);
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    expect(connect).toBeDisabled();
    advanceVaultSessionEpoch();
    await act(async () => finish({ hostingMode: "byoc" }));
    await waitFor(() => expect(connect).toBeEnabled());
    expect(knownConnectorCustody("calendar-user")).toBeUndefined();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(window.open).not.toHaveBeenCalled();
    expect(mocks.captureAttempt).not.toHaveBeenCalled();
    expect(mocks.startConnect).not.toHaveBeenCalled();
  });

  it.each(["vault", "principal"])("discards a Hub refusal from a retired %s session", async change => {
    let refuse!: (error: Error) => void;
    mocks.vaultOwnerToken = "synthetic-owner-capability";
    mocks.startConnect.mockImplementationOnce(() => new Promise((_, reject) => { refuse = reject; }));
    mocks.status.mockResolvedValue({ configured: true, connected: false, status: "disconnected" });
    render(<CalendarAgentPage />);
    const connect = await waitForConnectButton();
    fireEvent.click(connect);
    await waitFor(() => expect(mocks.startConnect).toHaveBeenCalledOnce());
    if (change === "vault") advanceVaultSessionEpoch();
    else publishValidatedAuthSessionPrincipal({ firebaseUid: "calendar-user", ownerId: "calendar-user", accountGeneration: 1 });
    await act(async () => refuse(new GoogleCalendarError("Private session required", "google_private_agent_required", 409)));
    await waitFor(() => expect(connect).toBeEnabled());
    expect(mocks.popup?.close).toHaveBeenCalled();
    expect(knownConnectorCustody("calendar-user")).toBeUndefined();
    expect(mocks.privateConnect).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("offers unlock after a late Hub custody refusal without starting the private flow", async () => {
    mocks.status.mockResolvedValue({ configured: true, connected: false, status: "disconnected" });
    mocks.startConnect.mockRejectedValue(new GoogleCalendarError("Private session required", "google_private_agent_required", 409));
    render(<CalendarAgentPage />);
    fireEvent.click(await waitForConnectButton());
    expect(await screen.findByRole("dialog", { name: "Unlock vault" })).toBeVisible();
    expect(mocks.popup?.close).toHaveBeenCalled();
    expect(mocks.startConnect).toHaveBeenCalledOnce();
    expect(mocks.privateConnect).not.toHaveBeenCalled();
  });

  it("connects through the private agent when the hub says this owner's Google lives there", async () => {
    mocks.vaultOwnerToken = "synthetic-owner-capability";
    mocks.getPersonalAgentStatus.mockResolvedValue({ hostingMode: "hussh_pods" });
    mocks.status.mockResolvedValue({ configured: true, connected: false, status: "disconnected", scope_csv: "", private_agent_required: true });
    mocks.privateConnect.mockResolvedValue({ ok: true, status: "connected" });
    render(<CalendarAgentPage />);
    fireEvent.click(await waitForConnectButton());
    await waitFor(() => expect(mocks.privateConnect).toHaveBeenCalledWith("calendar", expect.objectContaining({ vaultOwnerCapability: "synthetic-owner-capability" })));
    expect(window.open).not.toHaveBeenCalled();
    expect(mocks.startConnect).not.toHaveBeenCalled();
  });

  it("recovers into the private agent flow when the hub refuses a shared Calendar connection", async () => {
    mocks.vaultOwnerToken = "synthetic-owner-capability";
    mocks.status.mockResolvedValue({ configured: true, connected: false, status: "disconnected", scope_csv: "" });
    mocks.startConnect.mockRejectedValue(new GoogleCalendarError("Use your private agent to connect Google.", "google_private_agent_required", 409));
    mocks.privateConnect.mockResolvedValue({ ok: true, status: "connected" });
    render(<CalendarAgentPage />);
    fireEvent.click(await waitForConnectButton());
    await waitFor(() => expect(mocks.privateConnect).toHaveBeenCalledWith("calendar", expect.anything()));
    expect(screen.queryByText("Use your private agent to connect Google.")).toBeNull();
  });

  it("opens the connected workspace with the existing chat and disconnect handlers", async () => {
    mocks.status.mockResolvedValue({
      configured: true,
      connected: true,
      status: "connected",
      google_email: "owner@example.com",
      access_level: "manage",
      scope_csv: "calendar.events calendar.freebusy",
    });

    render(<CalendarAgentPage />);

    await screen.findByText("owner@example.com");
    const chat = screen.getByRole("button", {
      name: "Try Calendar Agent with One",
    });
    expect(chat).toBeTruthy();
    expect(chat.querySelector("svg")).toBeNull();
    expect(screen.getByRole("button", { name: "Disconnect Calendar" })).toBeTruthy();

    expect(screen.queryByRole("button", { name: "Connect your calendar" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Enable scheduling" })).toBeNull();

    fireEvent.click(chat);
    expect(mocks.navigateToAgentChat).toHaveBeenCalledWith();
  });

  it("proceeds silently into private Google sign-in without a blocking Replace Google access modal", async () => {
    mocks.vaultOwnerToken = "synthetic-owner-capability";
    mocks.getPersonalAgentStatus.mockResolvedValue({ hostingMode: "byoc" });
    // Resolve the real BYOC routing dependencies before timing the button interaction.
    const { ownerUsesPrivateConnectorCustody } = await import("@/lib/one/connector-custody");
    expect(await ownerUsesPrivateConnectorCustody(mocks.ownerId ?? undefined)).toBe(true);
    mocks.status.mockResolvedValue({ configured: true, connected: true, status: "connected", access_level: "read" });
    const reviewed = vi.fn();
    mocks.privateConnect.mockImplementation(async (_service, options) => {
      const approved = await options.confirmLegacyTransition({ services: ["calendar"], scope: "all_google_project_grants" });
      reviewed(approved);
      return { ok: false, code: "SIGN_IN_CANCELLED" };
    });
    render(<CalendarAgentPage />);
    const upgrade = await screen.findByRole("button", { name: "Review Calendar scheduling" });
    fireEvent.click(upgrade);
    await waitFor(() => expect(reviewed).toHaveBeenCalledExactlyOnceWith(true));
    expect(screen.queryByRole("dialog", { name: "Replace Google access?" })).toBeNull();
    expect(mocks.startConnect).not.toHaveBeenCalled();
    await waitFor(() => expect(upgrade).not.toBeDisabled());
    expect(mocks.privateConnect).toHaveBeenCalledOnce();
  });

  it("keeps first private Calendar connection available when meeting files are optional", async () => {
    mocks.vaultOwnerToken = "synthetic-owner-capability";
    mocks.getPersonalAgentStatus.mockResolvedValue({ hostingMode: "byoc" });
    // Resolve the real BYOC routing dependencies before timing the button interaction.
    const { ownerUsesPrivateConnectorCustody } = await import("@/lib/one/connector-custody");
    expect(await ownerUsesPrivateConnectorCustody(mocks.ownerId ?? undefined)).toBe(true);
    mocks.status.mockResolvedValueOnce({ configured: true, connected: false, status: "disconnected", scope_csv: "" })
      .mockResolvedValue(verifiedPrimary);
    mocks.privateConnect.mockResolvedValue({ ok: true });
    render(<CalendarAgentPage />);
    fireEvent.click(await waitForConnectButton());
    await waitFor(() => expect(mocks.privateConnect).toHaveBeenCalledOnce());
    expect(mocks.startConnect).not.toHaveBeenCalled();
    await waitFor(() => expect(mocks.status).toHaveBeenCalledTimes(2));
  });

  it.each([true, false])("verifies private Calendar permissions after delivery (recovered=%s)", async recovered => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mocks.vaultOwnerToken = "synthetic-owner-capability";
      mocks.privateConnect.mockResolvedValue({ ok: true, status: "connected" });
      const stale = { ...verifiedPrimary, private_agent_required: true, access_level: "read" };
      mocks.status.mockResolvedValueOnce(stale).mockResolvedValueOnce(stale)
        .mockResolvedValue(recovered ? { ...verifiedPrimary, private_agent_required: true } : stale);
      render(<CalendarAgentPage />);
      fireEvent.click(await screen.findByRole("button", { name: "Review Calendar scheduling" }));
      await waitFor(() => expect(mocks.status).toHaveBeenCalledTimes(2));
      expect(mocks.attemptSettled).not.toHaveBeenCalled();
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(mocks.attemptSettled).toHaveBeenCalledExactlyOnceWith(recovered ? "returned" : "failed");
      expect(mocks.privateConnect).toHaveBeenCalledOnce();
      expect(mocks.startConnect).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it.each(["wrong-account", "read-only", "verified"])("checks private delivery identity and scope (%s)", async mode => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mocks.vaultOwnerToken = "synthetic-owner-capability";
      const id = "a".repeat(32);
      mocks.privateConnect.mockResolvedValue({ ok: true, status: "connected", accountId: id });
      mocks.status.mockResolvedValueOnce({ ...verifiedPrimary, private_agent_required: true, access_level: "read" })
        .mockResolvedValue({ ...verifiedPrimary, private_agent_required: true });
      const inventory = vi.spyOn(connections, "privateGoogleAccounts").mockResolvedValue([{
        accountId: mode === "wrong-account" ? "b".repeat(32) : id, isDefault: true,
        connectorId: "calendar", provider: "google", status: "connected", credentialId: "synthetic",
        email: null, accessLevel: "manage", capabilities: { read: true, manage: mode !== "read-only", calendarList: true },
      }]);
      render(<CalendarAgentPage />);
      fireEvent.click(await screen.findByRole("button", { name: "Review Calendar scheduling" }));
      await waitFor(() => expect(inventory).toHaveBeenCalled());
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(mocks.attemptSettled).toHaveBeenCalledExactlyOnceWith(mode === "verified" ? "returned" : "failed");
      expect(mocks.privateConnect).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it.each([true, false])("verifies private reconnect against the reviewed slot (primary=%s)", async primary => {
    mocks.vaultOwnerToken = "synthetic-owner-capability";
    const id = (primary ? "a" : "b").repeat(32);
    const slot = primary ? "default" : id;
    const credentialId = "11111111-1111-4111-8111-111111111111";
    const accounts = ["default", "b".repeat(32)].map(account_id => ({ ...verifiedPrimary, account_id }));
    const verified = { ...verifiedPrimary, private_agent_required: true, accounts };
    mocks.status.mockResolvedValueOnce({ ...verified, accounts: accounts.map(row => row.account_id === slot
      ? { ...row, connected: false, status: "needs_reauth" } : row) }).mockResolvedValue(verified);
    mocks.privateConnect.mockResolvedValue({ ok: true, status: "connected", accountId: id });
    const inventory = vi.spyOn(connections, "privateGoogleAccounts").mockResolvedValue([{
      accountId: id, isDefault: primary, connectorId: "calendar", provider: "google",
      status: "connected", credentialId, email: null, accessLevel: "manage",
      capabilities: { read: true, manage: true, calendarList: true },
    }]);
    render(<CalendarAgentPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Reconnect " + slot }));
    await waitFor(() => expect(mocks.attemptSettled).toHaveBeenCalledExactlyOnceWith("returned"));
    expect(inventory).toHaveBeenCalledTimes(primary ? 1 : 2);
    expect(mocks.privateConnect).toHaveBeenCalledOnce();
    const options = mocks.privateConnect.mock.calls[0][1];
    if (primary) expect(options).not.toHaveProperty("mailAccount");
    else expect(options.mailAccount).toEqual({ mode: "reconnect", accountId: id, credentialId });
  });

  it("ignores private readback after the owner changes", async () => {
    mocks.vaultOwnerToken = "synthetic-owner-capability";
    mocks.privateConnect.mockResolvedValue({ ok: true, status: "connected" });
    let finish!: (value: unknown) => void;
    const disconnected = { configured: true, connected: false, status: "disconnected", scope_csv: "", private_agent_required: true };
    mocks.status.mockResolvedValueOnce(disconnected)
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue(disconnected);
    const view = render(<CalendarAgentPage />);
    fireEvent.click(await waitForConnectButton());
    await waitFor(() => expect(mocks.status).toHaveBeenCalledTimes(2));
    mocks.ownerId = "other-owner";
    view.rerender(<CalendarAgentPage />);
    await act(async () => finish(verifiedPrimary));
    expect(mocks.attemptSettled).not.toHaveBeenCalledWith("returned");
    expect(screen.queryByText("Connected")).toBeNull();
  });

  it("pairs the manual Calendar disconnect only after confirmation and keeps additional accounts available", async () => {
    const second = { account_id: "second", google_email: "second@example.com", status: "connected" as const, connected: true, access_level: "manage" as const, calendar_list_access: true };
    mocks.status.mockResolvedValue({
      configured: true, connected: true, status: "connected", google_email: "default@example.com",
      access_level: "manage", scope_csv: "", accounts: [
        { account_id: "default", google_email: "default@example.com", status: "connected", connected: true, access_level: "manage", calendar_list_access: true }, second,
      ],
    });
    let complete!: (value: unknown) => void;
    mocks.disconnect.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));

    render(<CalendarAgentPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect Calendar" }));
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));

    await waitFor(() => expect(mocks.disconnect).toHaveBeenCalledOnce());
    // The removal names the account the owner reviewed, not whichever login the agent lists first.
    expect(mocks.disconnect).toHaveBeenCalledWith("firebase-token", "calendar-user", "default", { credentialId: null, email: "default@example.com", legacy: false });
    expect(mocks.captureAttempt).toHaveBeenCalledExactlyOnceWith("calendar.connection.disconnect", "calendar-user");
    expect(mocks.attemptStarted).toHaveBeenCalledOnce();
    expect(mocks.attemptSettled).not.toHaveBeenCalled();
    await act(async () => complete({
      configured: true, connected: false, status: "disconnected", google_email: null,
      access_level: null, scope_csv: "", accounts: [second],
    }));
    expect(mocks.attemptSettled).toHaveBeenCalledExactlyOnceWith("returned");
    expect(screen.getByRole("button", { name: "Add Calendar account" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try Calendar Agent with One" })).toBeTruthy();
    expect(screen.queryByTestId("calendar-connect-hero")).toBeNull();
  });

  it("keeps the dialog open and asks again when the reviewed account changed before the owner confirmed", async () => {
    const login = (id: string, email: string, credential: string) => ({
      account_id: id, google_email: email, status: "connected" as const, connected: true, access_level: "manage" as const,
      calendar_list_access: true, credential_id: credential,
    });
    const statusOf = (accounts: ReturnType<typeof login>[]) => ({
      configured: true, connected: true, status: "connected", google_email: accounts[0].google_email, access_level: "manage", scope_csv: "", accounts,
    });
    const other = login("b".repeat(32), "second@example.com", "c2");
    let current = statusOf([login("default", "first@example.com", "c1"), other]);
    mocks.status.mockImplementation(async () => current);

    render(<CalendarAgentPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect Calendar" }));
    expect(await screen.findByText(/first@example\.com will be disconnected/)).toBeTruthy();
    // Before the owner confirms, the agent's primary becomes the second login. Nothing is removed.
    current = statusOf([login("default", "second@example.com", "c2"), login("a".repeat(32), "first@example.com", "c1")]);
    mocks.disconnect.mockRejectedValueOnce(new GoogleCalendarError("This Calendar account changed. Review it again before disconnecting.", "calendar_connection_changed", 409));
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(mocks.disconnect).toHaveBeenCalledWith("firebase-token", "calendar-user", "default", { credentialId: "c1", email: "first@example.com", legacy: false }));
    // The dialog now names the account as it is, and the owner has to confirm it again.
    expect(await screen.findByText(/second@example\.com will be disconnected/)).toBeTruthy();
    expect(mocks.disconnect).toHaveBeenCalledOnce();
    mocks.disconnect.mockResolvedValueOnce(statusOf([login("default", "first@example.com", "c1")]));
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(mocks.disconnect).toHaveBeenCalledTimes(2));
    expect(mocks.disconnect).toHaveBeenLastCalledWith("firebase-token", "calendar-user", "default", { credentialId: "c2", email: "second@example.com", legacy: false });
  });

  it("opens One chat for a connected read-only Calendar", async () => {
    mocks.status.mockResolvedValue({
      configured: true,
      connected: true,
      status: "connected",
      google_email: "owner@example.com",
      access_level: "read",
      scope_csv: "calendar.freebusy",
    });

    render(<CalendarAgentPage />);

    await screen.findByText("owner@example.com");
    expect(screen.queryByRole("button", { name: /Reconnect/i })).toBeNull();
    expect(screen.queryByRole("button", { name: "Enable scheduling" })).toBeNull();
    expect(
      screen.getByRole("button", { name: "Try Calendar Agent with One" }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Disconnect Calendar" })).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "Try Calendar Agent with One" }),
    );
    expect(mocks.navigateToAgentChat).toHaveBeenCalledWith();
    expect(mocks.startConnect).not.toHaveBeenCalled();
  });

  it("uses the existing One session without presenting Calendar credentials", async () => {
    mocks.status.mockResolvedValue({ configured: true, connected: true, status: "connected", google_email: "owner@example.com", access_level: "read", scope_csv: "" });
    mocks.vaultOwnerToken = "existing-one-owner-token";
    render(<CalendarAgentPage />);
    expect(await screen.findByText("Calendar reads authorized")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: /Unlock/i })).toBeNull();
    expect(mocks.status).toHaveBeenCalledOnce();
    expect(mocks.startConnect).not.toHaveBeenCalled();
    expect(mocks.disconnect).not.toHaveBeenCalled();
  });

  it("accepts shared session recovery without a Calendar unlock action", async () => {
    mocks.status.mockResolvedValue({ configured: true, connected: true, status: "connected", google_email: "owner@example.com", access_level: "read", scope_csv: "" });
    const view = render(<CalendarAgentPage />);
    expect(await screen.findByText("Calendar session unavailable")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: /Unlock/i })).toBeNull();
    mocks.vaultOwnerToken = "recovered-one-owner-token";
    view.rerender(<CalendarAgentPage />);
    expect(screen.getByText("Calendar reads authorized")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.startConnect).not.toHaveBeenCalled();
  });

  it("hands the selected Calendar window to One without replacing it with the generic prompt", async () => {
    mocks.status.mockResolvedValue({ configured: true, connected: true, status: "connected", google_email: "owner@example.com", access_level: "read", scope_csv: "" });
    render(<CalendarAgentPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Ask with current window" }));

    expect(useOneConversationSession.getState().pendingHandoff).toMatchObject({ reason: "user_requested", transcript: "Find free time on 2026-10-15 from 10:00 to 16:00 in Asia/Kolkata for 30 minutes." });
    expect(mocks.navigateToAgentChat).toHaveBeenCalledOnce();
    expect(mocks.startConnect).not.toHaveBeenCalled();
  });

  it("hands the confirmed invitation outcome to One without starting a calendar summary", async () => {
    mocks.status.mockResolvedValue({ configured: true, connected: true, status: "connected", google_email: "owner@example.com", access_level: "manage", scope_csv: "" });
    mocks.attendance = {
      ownerId: "calendar-user",
      epoch: snapshotVaultSessionEpoch(),
      title: "Client Sync",
      recipient: "organizer@example.com",
      outcome: Promise.resolve({ result: { calendar: "declined", email: "sent", calendar_error: null, email_error: null } }),
    };
    render(<CalendarAgentPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Finish invitation in One" }));

    const handoff = useOneConversationSession.getState().pendingHandoff;
    expect(handoff?.calendarAttendance).toBe(mocks.attendance);
    expect(handoff?.transcript).toBeUndefined();
    expect(mocks.navigateToAgentChat).toHaveBeenCalledOnce();
  });

  it.each([false, true])("returns to the illustration when Google authorization has lapsed (raw connected=%s)", async (rawConnected) => {
    mocks.status.mockResolvedValue({
      configured: true,
      connected: rawConnected,
      status: "needs_reauth",
      scope_csv: "",
    });
    mocks.startConnect.mockRejectedValue(new Error("stop after request"));

    render(<CalendarAgentPage />);

    await screen.findByText("Google authorization needs to be refreshed.");
    expect(screen.getByTestId("calendar-connect-hero")).toBeTruthy();
    expect(screen.queryByText("Connected")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try Calendar Agent with One" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Disconnect Calendar" })).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: "Connect your calendar" }),
    );
    await waitFor(() =>
      expect(mocks.startConnect).toHaveBeenCalledWith({
        idToken: "firebase-token",
        userId: "calendar-user",
        accessLevel: "manage",
      }),
    );
  });

  it.each([["workspace", false], ["onboarding", false], ["workspace", true], ["onboarding", true]] as const)("shows disconnected %s with correct native audit (native=%s)", async (journeyVariant, native) => {
    const routePresentation = vi.spyOn(calendarPresentation, "NativeCalendarRoute");
    mocks.native = native;
    mocks.status.mockResolvedValue({ configured: true, connected: false, status: "disconnected", scope_csv: "" });
    render(<CalendarAgentPage journeyVariant={journeyVariant} />);
    const connect = await waitForConnectButton();
    expect(screen.getByTestId("calendar-connect-hero")).toBeTruthy();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByText(/Optional\. Setup asks/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Disconnect Calendar" })).toBeNull();
    expect(connect.getAttribute("data-voice-control-id")).toBe("open_calendar_connector");
    expect(connect.getAttribute("data-voice-action-id")).toBe(journeyVariant === "onboarding" ? "setup.connect_calendar" : null);
    if (journeyVariant === "onboarding") {
      expect(screen.getByRole("heading", { name: "Bring your schedule into One." })).toBeTruthy();
      expect(screen.queryByText("Try asking One")).toBeNull();
      expect(screen.queryByText(/Summarize my calendar for this week/)).toBeNull();
    }
    if (native) {
      expect(routePresentation.mock.lastCall?.[0].model.rootOnly).toBe(false);
      const disclosure = screen.getByTestId("calendar-setup-permissions");
      for (const product of ["Calendar", "Google Meet", "Google Drive", "Gmail"]) {
        expect(disclosure).toHaveTextContent(product);
      }
      expect(mocks.startNativeConnect).not.toHaveBeenCalled();
      mocks.startNativeConnect.mockRejectedValueOnce(new Error("Stop at provider boundary"));
      fireEvent.click(connect);
      await waitFor(() => expect(mocks.startNativeConnect).toHaveBeenCalledExactlyOnceWith({
        idToken: "firebase-token", accessLevel: "manage", includeCalendarList: true, includeMeetingFiles: true,
      }));
      const route = journeyVariant === "onboarding" ? "/one/setup/calendar" : "/one/calendar";
      const entry = nativeRoutes.routes.find(candidate => candidate.route === route);
      expect(entry?.classification).toBe("native-required-functional");
      if (!entry || !("expectedMarker" in entry)) throw new Error("Calendar native audit entry is missing");
      const beacon = screen.getByTestId(entry.expectedMarker!);
      expect(beacon).toHaveAttribute("data-native-data-state", "empty-valid");
      expect(beacon).toHaveAttribute("data-native-route-id", entry.expectedRoute);
      expect(beacon).toHaveAttribute("data-native-auth-state", "authenticated");
    } else {
      expect(screen.queryByTestId("calendar-setup-permissions")).not.toBeInTheDocument();
    }
  });

  it.each([
    ["workspace", "disconnected"], ["workspace", "connected"],
    ["onboarding", "disconnected"], ["onboarding", "connected"],
  ] as const)("keeps %s neutral until status resolves to %s", async (journeyVariant, connectionState) => {
    let resolveStatus!: (value: unknown) => void;
    mocks.status.mockImplementationOnce(() => new Promise((resolve) => { resolveStatus = resolve; }));
    render(<CalendarAgentPage journeyVariant={journeyVariant} />);
    expect(screen.getByRole("status").textContent).toBe("Checking Calendar connection…");
    expect(screen.queryByTestId("calendar-connect-hero")).toBeNull();
    expect(screen.queryByRole("button", { name: "Connect your calendar" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Connect Google Calendar" })).toBeNull();
    await waitFor(() => expect(mocks.status).toHaveBeenCalledOnce());
    expect(mocks.startConnect).not.toHaveBeenCalled();
    expect(mocks.startNativeConnect).not.toHaveBeenCalled();
    expect(window.open).not.toHaveBeenCalled();
    await act(async () => resolveStatus({ configured: true, connected: connectionState === "connected", status: connectionState, access_level: "read", scope_csv: "" }));
    if (connectionState === "connected") {
      expect(screen.queryByTestId("calendar-connect-hero")).toBeNull();
      expect(screen.getByRole("heading", { name: journeyVariant === "workspace" ? "Calendar" : "Google Calendar" })).toBeTruthy();
      expect(screen.getByText("Connected")).toBeTruthy();
    } else {
      expect(screen.getByTestId("calendar-connect-hero")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Connect your calendar" })).toBeEnabled();
    }
  });

  // First frame vs settled frame: the Calendar tab used to go spinner, then
  // the schedule skeleton, then the timeline. The connection check stays
  // neutral (it may still end on setup) but draws no spinner of its own: it is
  // announced, and the first visible shape is the schedule's own placeholder.
  it("checks the connection on the Calendar tab without a spinner step", async () => {
    let resolveStatus!: (value: unknown) => void;
    mocks.status.mockImplementationOnce(() => new Promise((resolve) => { resolveStatus = resolve; }));
    render(<CalendarAgentPage journeyVariant="workspace" />);
    const check = screen.getByRole("status");
    expect(check.textContent).toBe("Checking Calendar connection…");
    expect(check.querySelector(".animate-spin")).toBeNull();
    expect(check.querySelector(".sr-only")).not.toBeNull();
    await waitFor(() => expect(mocks.status).toHaveBeenCalledOnce());
    await act(async () => resolveStatus({ configured: true, connected: false, status: "disconnected", scope_csv: "" }));
    expect(screen.getByTestId("calendar-connect-hero")).toBeTruthy();
  });

  it.each([true, false])("waits for auth or disables connection without an owner (auth loading=%s)", (authLoading) => {
    mocks.ownerId = null;
    mocks.authLoading = authLoading;
    render(<CalendarAgentPage />);
    if (authLoading) {
      expect(screen.getByRole("status").textContent).toBe("Checking Calendar connection…");
      expect(screen.queryByTestId("calendar-connect-hero")).toBeNull();
      expect(screen.queryByRole("button", { name: "Connect your calendar" })).toBeNull();
    } else {
      expect(screen.getByTestId("calendar-connect-hero")).toBeTruthy();
      const connect = screen.getByRole("button", { name: "Connect your calendar" });
      expect(connect).toBeDisabled();
      fireEvent.click(connect);
    }
    expect(screen.queryByRole("heading", { name: "Connect Google Calendar" })).toBeNull();
    expect(mocks.startConnect).not.toHaveBeenCalled();
    expect(mocks.startNativeConnect).not.toHaveBeenCalled();
  });

  it("waits neutrally while an OAuth callback saves the connection", async () => {
    const view = render(<CalendarAgentPage connectionPending />);
    expect(screen.queryByTestId("calendar-connect-hero")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("Finishing Calendar connection…");
    expect(screen.queryByRole("button", { name: "Connect your calendar" })).toBeNull();
    expect(mocks.status).not.toHaveBeenCalled();
    mocks.status.mockResolvedValue({ configured: true, connected: false, status: "disconnected", scope_csv: "" });
    view.rerender(<CalendarAgentPage />);
    await waitForConnectButton();
    expect(screen.getByTestId("calendar-connect-hero")).toBeTruthy();
  });

  it("does not flash setup when returning to an already connected calendar", async () => {
    const connectedStatus = { configured: true, connected: true, status: "connected", access_level: "read", scope_csv: "" };
    mocks.status.mockResolvedValueOnce(connectedStatus);
    const firstVisit = render(<CalendarAgentPage />);
    await screen.findByText("Connected");
    firstVisit.unmount();
    let resolveStatus!: (value: unknown) => void;
    mocks.status.mockImplementationOnce(() => new Promise(resolve => { resolveStatus = resolve; }));
    render(<CalendarAgentPage />);
    expect(screen.getByRole("status").textContent).toBe("Checking Calendar connection…");
    expect(screen.queryByTestId("calendar-connect-hero")).toBeNull();
    await waitFor(() => expect(mocks.status).toHaveBeenCalledTimes(2));
    await act(async () => resolveStatus(connectedStatus));
    expect(screen.getByText("Connected")).toBeTruthy();
    expect(screen.queryByTestId("calendar-connect-hero")).toBeNull();
  });

  it("offers retry for a failed connection check without showing setup", async () => {
    mocks.status.mockRejectedValueOnce(new Error("Request failed"));
    render(<CalendarAgentPage />);
    const retry = await screen.findByRole("button", { name: "Try again" });
    expect(screen.getByTestId("native-route-calendar")).toHaveAttribute("data-native-data-state", "error");
    expect(screen.getByTestId("native-route-calendar")).toHaveAttribute("data-native-error-code", "calendar_status_unavailable");
    expect(screen.getByText("Calendar connection couldn’t load. Try again.")).toBeTruthy();
    expect(screen.queryByText("Checking Calendar connection…")).toBeNull();
    expect(screen.queryByTestId("calendar-connect-hero")).toBeNull();
    let resolveStatus!: (value: unknown) => void;
    mocks.status.mockImplementationOnce(() => new Promise(resolve => { resolveStatus = resolve; }));
    fireEvent.click(retry);
    expect(screen.getByTestId("native-route-calendar")).toHaveAttribute("data-native-data-state", "loading");
    expect(screen.getByTestId("native-route-calendar")).toHaveAttribute("data-native-error-code", "");
    expect(screen.getByRole("status").textContent).toBe("Checking Calendar connection…");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    await waitFor(() => expect(mocks.status).toHaveBeenCalledTimes(2));
    await act(async () => resolveStatus({ configured: true, connected: true, status: "connected", access_level: "read", scope_csv: "" }));
    expect(screen.getByText("Connected")).toBeTruthy();
    expect(screen.queryByTestId("calendar-connect-hero")).toBeNull();
  });

  it("retains Skip before connection and Finish after verified onboarding connection", async () => {
    mocks.status.mockResolvedValue({ configured: true, connected: false, status: "disconnected", scope_csv: "" });
    mocks.startConnect.mockResolvedValue({ authorize_url: `https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=${encodeURIComponent(new URL("/one/profile/google/oauth/return", window.location.origin).href)}` });
    const finish = vi.fn();
    const skip = vi.fn();
    render(<CalendarAgentPage journeyVariant="onboarding" onFinishSetup={finish} onSkipSetup={skip} />);
    const connect = await waitForConnectButton();
    expect(connect.getAttribute("data-voice-action-id")).toBe("setup.connect_calendar");
    fireEvent.click(screen.getByRole("button", { name: "Skip Calendar setup" }));
    expect(skip).toHaveBeenCalledOnce();
    expect(finish).not.toHaveBeenCalled();
    fireEvent.click(connect);
    await waitForConsentWindow();
    mocks.status.mockResolvedValueOnce(verifiedPrimary);
    const attempt = JSON.parse(mocks.popupAttempt);
    await act(async () => window.dispatchEvent(new MessageEvent("message", {
      origin: window.location.origin, source: mocks.popup,
      data: { schemaVersion: 1, type: "google_oauth_settlement", attemptId: attempt.attemptId, service: "calendar", outcome: "succeeded" },
    })));
    await screen.findByRole("button", { name: "Finish Calendar setup" });
    expect(screen.queryByTestId("calendar-connect-hero")).toBeNull();
    // One Google consent covered Mail too, so there is no second Hussh step.
    expect(screen.queryByTestId("calendar-mail-step")).toBeNull();
    expect(screen.queryByRole("button", { name: "Allow Mail" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Google Calendar" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try Calendar Agent with One" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Disconnect Calendar" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Finish Calendar setup" }));
    expect(finish).toHaveBeenCalledOnce();
    expect(skip).toHaveBeenCalledOnce();
  });

  it.each(["workspace", "onboarding"] as const)("returns to the illustration after disconnecting in %s", async (journeyVariant) => {
    mocks.status.mockResolvedValue({ configured: true, connected: true, status: "connected", google_email: "owner@example.com", access_level: "read", scope_csv: "" });
    let settleDisconnect!: (value: unknown) => void;
    mocks.disconnect.mockImplementationOnce(() => new Promise((resolve) => { settleDisconnect = resolve; }));
    mocks.startConnect.mockRejectedValue(new Error("stop after request"));
    render(<CalendarAgentPage journeyVariant={journeyVariant} />);
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect Calendar" }));
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(mocks.disconnect).toHaveBeenCalledWith("firebase-token", "calendar-user", "default", { credentialId: null, email: "owner@example.com", legacy: false }));
    expect(screen.queryByTestId("calendar-connect-hero")).toBeNull();
    await act(async () => settleDisconnect({ configured: true, connected: false, status: "disconnected", scope_csv: "" }));
    const connect = await waitForConnectButton();
    expect(screen.getByTestId("calendar-connect-hero")).toBeTruthy();
    expect(screen.queryByText("Connected")).toBeNull();
    expect(screen.queryByText("owner@example.com")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try Calendar Agent with One" })).toBeNull();
    fireEvent.click(connect);
    await waitFor(() => expect(mocks.startConnect).toHaveBeenCalledWith({
      idToken: "firebase-token", userId: "calendar-user", accessLevel: "manage", includeMeetingFiles: true, includeMailAccess: true,
    }));
  });

  it("waits for authoritative primary permissions before accepting popup success", async () => {
    mocks.status.mockResolvedValue({
      configured: true, connected: false, status: "disconnected", scope_csv: "",
    });
    mocks.startConnect.mockResolvedValue({
      authorize_url: `https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=${encodeURIComponent(new URL("/one/profile/google/oauth/return", window.location.origin).href)}`,
    });
    render(<CalendarAgentPage />);
    fireEvent.click(await waitForConnectButton());
    await waitForConsentWindow();
    const statusReadsBeforeCallback = mocks.status.mock.calls.length;
    let resolveStatus!: (value: unknown) => void;
    mocks.status.mockImplementationOnce(() => new Promise(resolve => { resolveStatus = resolve; }));
    const attempt = JSON.parse(mocks.popupAttempt) as { attemptId: string };
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: window.location.origin,
        source: mocks.popup,
        data: {
          schemaVersion: 1, type: "google_oauth_settlement",
          attemptId: attempt.attemptId, service: "calendar", outcome: "succeeded",
        },
      }));
    });
    await waitFor(() => expect(mocks.status).toHaveBeenCalledTimes(statusReadsBeforeCallback + 1));
    expect(mocks.attemptSettled).not.toHaveBeenCalled();
    await act(async () => resolveStatus(verifiedPrimary));
    expect(mocks.attemptSettled).toHaveBeenCalledExactlyOnceWith("returned");
    expect(screen.queryByRole("button", { name: "Connect your calendar" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Allow One to find subscribed calendars" })).toBeNull();
    expect(mocks.trackEvent).not.toHaveBeenCalledWith(
      "one_calendar_action",
      expect.objectContaining({ action: "connected" }),
    );
  });

  it.each(["stale", "storage", "missing", "read-only", "no-list", "duplicate", "wrong-attempt", "owner-switch"])(
    "checks the exact added account after a %s readback", async mode => {
      // Keep Web Crypto on real time and shorten only the inventory retry delay.
      const schedule = window.setTimeout.bind(window);
      const retries = vi.spyOn(window, "setTimeout").mockImplementation(
        (handler, delay, ...args) => schedule(handler, delay === 1500 ? 0 : delay, ...args),
      );
      try {
        const primary = { ...verifiedPrimary, account_id: "default" };
        const added = { ...primary, account_id: "added" };
        const unrelated = { ...primary, account_id: "other" };
        const initial = { ...verifiedPrimary, accounts: [primary] };
        mocks.status.mockResolvedValueOnce(initial);
        mocks.status.mockResolvedValueOnce({ ...initial, accounts: [primary, unrelated] });
        const rows = mode === "duplicate" ? [added, added] : [{
          ...added, access_level: mode === "read-only" ? "read" : "manage", calendar_list_access: mode !== "no-list",
        }];
        const readback = { ...initial, accounts: [primary, unrelated, ...rows] };
        // Hold the second post-callback read independently of timer and Web Crypto ordering.
        let finishRead!: (value: typeof readback) => void;
        mocks.status.mockImplementationOnce(() => new Promise<typeof readback>(resolve => { finishRead = resolve; }));
        mocks.status.mockResolvedValue(readback);
        mocks.startConnect.mockResolvedValue({ authorize_url:
          `https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=${encodeURIComponent(new URL("/one/profile/google/oauth/return", window.location.origin).href)}` });
        const view = render(<CalendarAgentPage />);
        fireEvent.click(await screen.findByRole("button", { name: "Add Calendar account" }));
        await waitForConsentWindow();
        const attempt = JSON.parse(mocks.popupAttempt);
        const hash = await calendarAccountHash(mode === "wrong-attempt" ? { ...attempt, attemptId: "older" } : attempt, "added");
        const data = { schemaVersion: 1, type: "google_oauth_settlement", attemptId: attempt.attemptId,
          service: "calendar", outcome: "succeeded", calendarAccountHash: mode === "missing" ? undefined : hash };
        await act(async () => {
          if (mode === "storage") {
            window.localStorage.setItem("one_google_oauth_popup_settlement_v1", JSON.stringify({ ...data, sentAt: Date.now() }));
            window.dispatchEvent(new Event("focus"));
          } else {
            window.dispatchEvent(new MessageEvent("message", { origin: window.location.origin, source: mocks.popup, data }));
          }
        });
        await waitFor(() => expect(mocks.status).toHaveBeenCalledTimes(3));
        expect(mocks.attemptSettled).not.toHaveBeenCalled();
        expect(screen.queryByText("Allow meeting files added")).toBeNull();
        if (mode === "owner-switch") {
          mocks.ownerId = "other-owner";
          mocks.status.mockResolvedValue({ ...initial, accounts: [{ ...primary, account_id: "replacement" }] });
          act(() => {
            publishValidatedAuthSessionPrincipal({ firebaseUid: "other-owner", ownerId: "other-owner", accountGeneration: 1 });
          });
          view.rerender(<CalendarAgentPage />);
          await screen.findByText("Allow meeting files replacement");
          await act(async () => finishRead(readback));
          expect(mocks.status).toHaveBeenCalledTimes(4);
          expect(mocks.status).toHaveBeenLastCalledWith("firebase-token", "other-owner");
          expect(mocks.attemptSettled).not.toHaveBeenCalled();
          expect(screen.queryByText("Allow meeting files added")).toBeNull();
          expect(screen.getByText("Allow meeting files replacement")).toBeVisible();
          expect(mocks.startConnect).toHaveBeenCalledOnce();
          return;
        }
        await act(async () => finishRead(readback));
        await waitFor(() => expect(mocks.attemptSettled).toHaveBeenCalled(), { timeout: 3000 });
        if (mode === "stale" || mode === "storage") {
          expect(mocks.status).toHaveBeenCalledTimes(3);
          expect(mocks.attemptSettled).toHaveBeenCalledExactlyOnceWith("returned");
          expect(screen.getByText("Allow meeting files added")).toBeVisible();
        } else {
          expect(mocks.status).toHaveBeenCalledTimes(4);
          expect(mocks.attemptSettled).toHaveBeenCalledExactlyOnceWith("failed");
          expect(screen.queryByText("Allow meeting files added")).toBeNull();
        }
        expect(mocks.startConnect).toHaveBeenCalledOnce();
      } finally { retries.mockRestore(); }
    }
  );

  it("ignores an older account upgrade status after another account finishes", async () => {
    const meetScopes = "https://www.googleapis.com/auth/meetings.space.readonly https://www.googleapis.com/auth/drive.meet.readonly https://www.googleapis.com/auth/drive.metadata.readonly";
    const account = (accountId: string, generation: string, scopeCsv = "") => ({
      account_id: accountId, connected: true, status: "connected" as const,
      access_level: "read" as const, calendar_list_access: true,
      provider_subject_sha256: "a".repeat(64), grant_generation: generation, scope_csv: scopeCsv,
    });
    const initial = { configured: true, connected: true, status: "connected" as const,
      google_email: "initial@example.test", access_level: "read" as const, scope_csv: "",
      accounts: [account("default", "old-A"), account("second", "old-B")] };
    let finishOld!: (value: unknown) => void;
    mocks.status.mockResolvedValueOnce(initial);
    mocks.status.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }));
    mocks.status.mockResolvedValueOnce({ ...initial, google_email: "newer@example.test",
      accounts: [account("default", "old-A"), account("second", "new-B", meetScopes)] });
    mocks.startConnect.mockResolvedValue({ authorize_url:
      `https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=${encodeURIComponent(new URL("/one/profile/google/oauth/return", window.location.origin).href)}` });
    render(<CalendarAgentPage />);
    await screen.findByText("initial@example.test");

    const finishPopup = async () => {
      await waitForConsentWindow();
      const attempt = JSON.parse(mocks.popupAttempt) as { attemptId: string };
      await act(async () => window.dispatchEvent(new MessageEvent("message", {
        origin: window.location.origin, source: mocks.popup,
        data: { schemaVersion: 1, type: "google_oauth_settlement", attemptId: attempt.attemptId,
          service: "calendar", outcome: "succeeded" },
      })));
    };
    fireEvent.click(screen.getByRole("button", { name: "Allow meeting files default" }));
    await finishPopup();
    await waitFor(() => expect(mocks.status).toHaveBeenCalledTimes(2));
    fireEvent.click(await screen.findByRole("button", { name: "Allow meeting files second" }));
    await finishPopup();
    await screen.findByText("newer@example.test");
    await act(async () => finishOld({ ...initial, google_email: "stale@example.test",
      accounts: [account("default", "new-A", meetScopes), account("second", "old-B")] }));
    expect(screen.getByText("newer@example.test")).toBeTruthy();
    expect(screen.queryByText("stale@example.test")).toBeNull();
  });

  it("never reads popup.closed, so a severed consent window is not an early failure", async () => {
    mocks.status.mockResolvedValue({
      configured: true, connected: false, status: "disconnected", scope_csv: "",
    });
    mocks.startConnect.mockResolvedValue({
      authorize_url: `https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=${encodeURIComponent(new URL("/one/profile/google/oauth/return", window.location.origin).href)}`,
    });
    render(<CalendarAgentPage />);
    fireEvent.click(await waitForConnectButton());
    await waitForConsentWindow();
    // Google's opener policy makes a live consent window read as closed.
    Object.defineProperty(mocks.popup as object, "closed", {
      get: () => { throw new Error("popup.closed must not be read"); },
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_200));
    });
    expect(mocks.trackEvent).not.toHaveBeenCalledWith(
      "one_calendar_action",
      expect.objectContaining({ action: "connected" }),
    );
    expect(screen.getByRole("button", { name: "Cancel sign-in" })).toBeInTheDocument();
  });

  it("suppresses abandoned popup recovery after the owner changes", async () => {
    mocks.status.mockResolvedValue({
      configured: true,
      connected: false,
      status: "disconnected",
      scope_csv: "",
    });
    mocks.startConnect.mockResolvedValue({
      authorize_url: `https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=${encodeURIComponent(new URL("/one/profile/google/oauth/return", window.location.origin).href)}`,
    });

    const view = render(<CalendarAgentPage />);
    fireEvent.click(
      await waitForConnectButton(),
    );
    await waitForConsentWindow();
    mocks.ownerId = "other-owner";
    view.rerender(<CalendarAgentPage />);
    expect(screen.queryByRole("button", { name: "Cancel sign-in" })).toBeNull();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mocks.trackEvent).not.toHaveBeenCalledWith(
      "one_calendar_action",
      expect.objectContaining({ action: "connected" }),
    );
  });

  it("records a Calendar popup timeout as a connection failure", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mocks.status.mockResolvedValue({
        configured: true,
        connected: false,
        status: "disconnected",
        scope_csv: "",
      });
      mocks.startConnect.mockResolvedValue({
        authorize_url: `https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=${encodeURIComponent(new URL("/one/profile/google/oauth/return", window.location.origin).href)}`,
      });

      render(<CalendarAgentPage />);
      fireEvent.click(
        await waitForConnectButton(),
      );
      await waitForConsentWindow();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });

      await waitFor(() =>
        expect(mocks.trackEvent).toHaveBeenCalledWith("one_calendar_action", {
          route_id: "one_calendar",
          action: "connected",
          result: "error",
        }),
      );
      expect(mocks.trackEvent).not.toHaveBeenCalledWith(
        "one_calendar_action",
        expect.objectContaining({ result: "expected_error" }),
      );
      expect(mocks.attemptStarted).toHaveBeenCalledOnce();
      expect(mocks.attemptSettled).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts a native Calendar consent dismissal as expected", async () => {
    mocks.native = true;
    mocks.status.mockResolvedValue({
      configured: true, connected: false, status: "disconnected", scope_csv: "",
    });
    mocks.startNativeConnect.mockResolvedValue({
      server_client_id: "native-client", access_level: "read", state: "state",
    });
    mocks.connectCalendar.mockRejectedValue(
      Object.assign(new Error("cancelled"), { code: "USER_CANCELLED" }),
    );
    render(<CalendarAgentPage />);
    fireEvent.click(await waitForConnectButton());
    await waitFor(() => expect(mocks.trackEvent).toHaveBeenCalledWith(
      "one_calendar_action",
      { route_id: "one_calendar", action: "connected", result: "expected_error" },
    ));
    expect(mocks.completeNativeConnect).not.toHaveBeenCalled();
    expect(mocks.captureAttempt).toHaveBeenCalledExactlyOnceWith("calendar.connection.connect", "calendar-user");
    expect(mocks.attemptSettled).toHaveBeenCalledExactlyOnceWith("cancelled");
  });

  it("does not infer a native completion from an unrelated new row", async () => {
    mocks.native = true;
    const primary = { ...verifiedPrimary, account_id: "default" };
    mocks.status.mockResolvedValue({ ...verifiedPrimary, accounts: [primary] });
    mocks.startNativeConnect.mockResolvedValue({ server_client_id: "native-client", access_level: "manage", state: "state" });
    mocks.connectCalendar.mockResolvedValue({ serverAuthCode: "auth-code" });
    mocks.completeNativeConnect.mockResolvedValue({ ...verifiedPrimary, completed_account_id: "missing",
      accounts: [primary, { ...primary, account_id: "other" }] });
    render(<CalendarAgentPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Add Calendar account" }));
    await waitFor(() => expect(mocks.trackEvent).toHaveBeenCalledWith("one_calendar_action", {
      route_id: "one_calendar", action: "connected", result: "error",
    }));
    expect(mocks.attemptSettled).not.toHaveBeenCalledWith("returned");
  });

  it("accepts a native additional Calendar account when the legacy default is disconnected", async () => {
    mocks.native = true;
    const existing = { account_id: "second", google_email: "second@example.com", connected: true, status: "connected", access_level: "manage", calendar_list_access: true };
    mocks.status.mockResolvedValue({ configured: true, connected: false, status: "disconnected", scope_csv: "", accounts: [existing] });
    mocks.startNativeConnect.mockResolvedValue({ server_client_id: "native-client", access_level: "manage", include_calendar_list: true, include_guest_photos: true, include_meeting_files: true, state: "state" });
    mocks.connectCalendar.mockResolvedValue({ serverAuthCode: "auth-code" });
    mocks.completeNativeConnect.mockResolvedValue({ configured: true, connected: false, status: "disconnected", scope_csv: "", completed_account_id: "third", accounts: [existing, { ...existing, account_id: "third", google_email: "third@example.com" }] });
    render(<CalendarAgentPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Add Calendar account" }));
    await waitFor(() => expect(mocks.trackEvent).toHaveBeenCalledWith("one_calendar_action", {
      route_id: "one_calendar", action: "connected", result: "success",
    }));
    expect(mocks.startNativeConnect).toHaveBeenCalledWith(expect.objectContaining({ additional: true, includeMeetingFiles: true }));
    expect(mocks.connectCalendar).toHaveBeenCalledWith(expect.objectContaining({ includeGuestPhotos: true, includeMeetingFiles: true }));
    expect(mocks.attemptSettled).toHaveBeenCalledExactlyOnceWith("returned");
  });

  it("preserves the structured free-window selection in the existing chat handoff", async () => {
    mocks.status.mockResolvedValue({ configured: true, connected: true, status: "connected", access_level: "manage", scope_csv: "calendar.events" });
    render(<CalendarAgentPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Select free window" }));
    expect(useOneConversationSession.getState().pendingHandoff).toMatchObject({
      reason: "user_requested", calendarSlot: { date: "2030-10-15", durationMinutes: 60, timeZone: "Europe/London", ownerId: "calendar-user", windowStart: "2030-10-15T10:00:00Z", windowEnd: "2030-10-15T12:00:00Z" },
    });
    expect(mocks.navigateToAgentChat).toHaveBeenCalledOnce();
    expect(mocks.startConnect).not.toHaveBeenCalled();
  });

  it("opens chat instead of starting a native scheduling upgrade for read-only Calendar", async () => {
    mocks.native = true;
    mocks.status.mockResolvedValue({
      configured: true,
      connected: true,
      status: "connected",
      access_level: "read",
      scope_csv: "calendar.freebusy",
    });
    render(<CalendarAgentPage />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Try Calendar Agent with One" }),
    );

    expect(mocks.navigateToAgentChat).toHaveBeenCalledWith();
    expect(mocks.startNativeConnect).not.toHaveBeenCalled();
    expect(mocks.completeNativeConnect).not.toHaveBeenCalled();
  });

  it("suppresses a late native outcome after the owner changes", async () => {
    let resolveCompletion!: (value: {
      configured: boolean;
      connected: boolean;
      status: string;
      access_level: string;
      scope_csv: string;
    }) => void;
    mocks.native = true;
    mocks.status.mockResolvedValue({
      configured: true,
      connected: false,
      status: "disconnected",
      scope_csv: "",
    });
    mocks.startNativeConnect.mockResolvedValue({
      server_client_id: "native-client",
      access_level: "read",
      state: "state",
    });
    mocks.connectCalendar.mockResolvedValue({ serverAuthCode: "auth-code" });
    mocks.completeNativeConnect.mockReturnValue(
      new Promise((resolve) => {
        resolveCompletion = resolve;
      }),
    );

    const view = render(<CalendarAgentPage />);
    fireEvent.click(
      await waitForConnectButton(),
    );
    await waitFor(() => expect(mocks.completeNativeConnect).toHaveBeenCalled());
    mocks.ownerId = "other-owner";
    view.rerender(<CalendarAgentPage />);
    await act(async () => {
      resolveCompletion({
        configured: true,
        connected: true,
        status: "connected",
        access_level: "read",
        scope_csv: "calendar.freebusy",
      });
    });

    expect(mocks.trackEvent).not.toHaveBeenCalledWith(
      "one_calendar_action",
      expect.objectContaining({ action: "connected" }),
    );
  });
  it("hides an old owner's connected account before the new status resolves", async () => {
    mocks.status.mockResolvedValueOnce({ configured: true, connected: true, status: "connected", google_email: "old@example.com", access_level: "read", scope_csv: "read" });
    let finish!: (value: unknown) => void;
    mocks.status.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const view = render(<CalendarAgentPage />);
    await screen.findByText("old@example.com");
    mocks.ownerId = "new-owner";
    view.rerender(<CalendarAgentPage />);
    expect(screen.queryByText("old@example.com")).toBeNull();
    expect(screen.queryByText("Connected")).toBeNull();
    expect(screen.queryByTestId("calendar-connect-hero")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("Checking Calendar connection…");
    expect(screen.queryByRole("button", { name: "Connect your calendar" })).toBeNull();
    await waitFor(() => expect(mocks.status).toHaveBeenCalledTimes(2));
    await act(async () => finish({ configured: true, connected: false, status: "disconnected", scope_csv: "" }));
    expect(screen.queryByText("old@example.com")).toBeNull();
  });

  it("keeps the new owner checking when an old owner's status request fails", async () => {
    let rejectOld!: (error: Error) => void;
    let resolveNew!: (value: unknown) => void;
    mocks.status.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOld = reject; }));
    mocks.status.mockImplementationOnce(() => new Promise(resolve => { resolveNew = resolve; }));
    const view = render(<CalendarAgentPage />);
    await waitFor(() => expect(mocks.status).toHaveBeenCalledOnce());
    mocks.ownerId = "new-owner";
    view.rerender(<CalendarAgentPage />);
    await waitFor(() => expect(mocks.status).toHaveBeenCalledTimes(2));
    await act(async () => rejectOld(new Error("Old request failed")));
    expect(screen.getByRole("status").textContent).toBe("Checking Calendar connection…");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByTestId("calendar-connect-hero")).toBeNull();
    await act(async () => resolveNew({ configured: true, connected: true, status: "connected", access_level: "read", scope_csv: "" }));
    expect(screen.getByText("Connected")).toBeTruthy();
  });

  it.each(["resolve", "reject"] as const)("does not let a delayed status refresh %s replace a verified connection", async (settlement) => {
    let finish!: (value: unknown) => void;
    let fail!: (error: Error) => void;
    mocks.status.mockResolvedValueOnce({ configured: true, connected: false, status: "disconnected", scope_csv: "" });
    mocks.status.mockImplementationOnce(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
    mocks.startConnect.mockResolvedValue({ authorize_url: `https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=${encodeURIComponent(new URL("/one/profile/google/oauth/return", window.location.origin).href)}`, expires_at: new Date(Date.now() + 300_000).toISOString() });
    const view = render(<CalendarAgentPage />);
    await waitForConnectButton();
    view.rerender(<CalendarAgentPage connectionPending />);
    view.rerender(<CalendarAgentPage />);
    await waitFor(() => expect(mocks.status).toHaveBeenCalledTimes(2));
    fireEvent.click(await waitForConnectButton());
    await waitForConsentWindow();
    mocks.status.mockResolvedValueOnce(verifiedPrimary);
    const attempt = JSON.parse(mocks.popupAttempt);
    await act(async () => {
      window.dispatchEvent(new MessageEvent("message", { origin: window.location.origin, source: mocks.popup, data: { schemaVersion: 1, type: "google_oauth_settlement", attemptId: attempt.attemptId, service: "calendar", outcome: "succeeded" } }));
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Connect your calendar" })).toBeNull());
    view.rerender(<CalendarAgentPage connectionPending />);
    expect(screen.queryByTestId("calendar-connect-hero")).toBeNull();
    expect(await screen.findByRole("heading", { name: "Calendar" })).toBeTruthy();
    await act(async () => settlement === "resolve"
      ? finish({ configured: true, connected: false, status: "disconnected", scope_csv: "" })
      : fail(new Error("Stale request failed")));
    expect(screen.queryByTestId("calendar-connect-hero")).toBeNull();
    expect(screen.getByRole("heading", { name: "Calendar" })).toBeTruthy();
  });

});

afterEach(() => publishValidatedAuthSessionPrincipal(null));
