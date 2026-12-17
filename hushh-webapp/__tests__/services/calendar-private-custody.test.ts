import { beforeEach, describe, expect, it, vi } from "vitest";

const apiFetch = vi.hoisted(() => vi.fn());
const ownerPodRequest = vi.hoisted(() => vi.fn());
const privateStatus = vi.hoisted(() => vi.fn());
const disconnectPrivate = vi.hoisted(() => vi.fn());
const privateAccounts = vi.hoisted(() => vi.fn());
const disconnectAccount = vi.hoisted(() => vi.fn());
const session = vi.hoisted(() => ({ ownerId: "custody-owner" as string | undefined }));
vi.mock("@/lib/services/api-service", () => ({ ApiService: { apiFetch, ownerPodRequest } }));
const routingRead = vi.hoisted(() => vi.fn(async () => false));
vi.mock("@/lib/services/private-agent-specialist-chat", () => ({ ownerContentIsPrivate: routingRead }));
vi.mock("@/lib/auth/session-owner", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/auth/session-owner")>()),
  snapshotValidatedAuthSessionPrincipal: () => (session.ownerId ? { ownerId: session.ownerId, firebaseUid: `fb-${session.ownerId}`, generation: 1 } : null),
}));
vi.mock("@/lib/services/private-google-connections", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/services/private-google-connections")>()),
  privateGoogleStatus: privateStatus,
  disconnectPrivateGoogle: disconnectPrivate,
  privateGoogleAccounts: privateAccounts,
  disconnectPrivateGoogleAccount: disconnectAccount,
}));

import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { knownConnectorCustody, resetConnectorCustodyForTests, sessionUsesPrivateConnectorCustody } from "@/lib/one/connector-custody";
import { GmailReceiptsService } from "@/lib/services/gmail-receipts-service";
import { GoogleCalendarError } from "@/lib/services/google-calendar-transport";
import { calendarDisconnectReview } from "@/lib/calendar/calendar-account-status";
import { GoogleCalendarService } from "@/lib/services/google-calendar-service";
import { PrivateGoogleAccountListUnsupportedError, PrivateGoogleUnsupportedError } from "@/lib/services/private-google-connections";

const shared = (body: object) => Response.json({ connected: false, status: "disconnected", accounts: [], ...body });
const connected = { connectorId: "calendar", status: "connected", accessLevel: "manage", capabilities: { read: true, manage: true, calendarList: true }, accountEmail: "owner@example.com" };
const auth = { firebaseIdToken: "token" };
const source = { id: "owner@example.com", name: "Owner", primary: true };

async function becomePrivateOwner(owner = "custody-owner") {
  session.ownerId = owner;
  apiFetch.mockResolvedValueOnce(shared({ private_agent_required: true }));
  privateStatus.mockResolvedValue(connected);
  return GoogleCalendarService.status("token", owner);
}

describe("Unified Sovereign-Pod Connector Custody across Calendar and Mail", () => {
  beforeEach(() => {
    resetConnectorCustodyForTests();
    apiFetch.mockReset();
    ownerPodRequest.mockReset();
    privateStatus.mockReset();
    disconnectPrivate.mockReset();
    // The default agent is an older one that has no account list; a test that lists them, or fails to, says so.
    privateAccounts.mockReset().mockRejectedValue(new PrivateGoogleAccountListUnsupportedError("calendar"));
    disconnectAccount.mockReset();
    session.ownerId = "custody-owner";
    routingRead.mockReset().mockResolvedValue(false);
  });

  it("rejects a retired status hint before reading private accounts", async () => {
    privateStatus.mockResolvedValue(connected);
    let finish!: (value: Response) => void;
    apiFetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const status = GoogleCalendarService.status("token", "custody-owner");
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    advanceVaultSessionEpoch();
    finish(shared({ private_agent_required: true }));
    await expect(status).rejects.toThrow("POD_OWNER_CHANGED");
    expect(knownConnectorCustody("custody-owner")).toBeUndefined();
    expect(privateStatus).not.toHaveBeenCalled();
    expect(privateAccounts).not.toHaveBeenCalled();
  });

  it.each(["vault", "principal"])("never falls back to Shared for a retired %s lookup", async change => {
    let finish!: (value: boolean) => void;
    routingRead.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
    const stale = sessionUsesPrivateConnectorCustody();
    if (change === "vault") advanceVaultSessionEpoch();
    else session.ownerId = "replacement";
    finish(true);
    await expect(stale).rejects.toThrow("POD_OWNER_CHANGED");
    expect(knownConnectorCustody(session.ownerId ?? "")).toBeUndefined();
    await expect(sessionUsesPrivateConnectorCustody()).resolves.toBe(false);
    expect(routingRead).toHaveBeenCalledTimes(2);
  });

  it("routes Confidential Sandbox and BYOC owners directly to their private agent on Turn 1 without touching the hub", async () => {
    session.ownerId = "sandbox-owner";
    routingRead.mockResolvedValue(true);
    privateStatus.mockImplementation(async (connector: string) => ({
      connectorId: connector,
      status: "connected",
      accessLevel: "manage",
      capabilities: { read: true, manage: true, calendarList: connector === "calendar" },
      ...(connector === "calendar" ? { accountEmail: "sandbox@hussh.si" } : {}),
    }));

    const cal = await GoogleCalendarService.status("token", "sandbox-owner");
    expect(cal).toMatchObject({ connected: true, google_email: "sandbox@hussh.si", calendar_list_access: true });
    const mail = await GmailReceiptsService.getStatus({ idToken: "token", userId: "sandbox-owner", force: true });
    expect(mail).toMatchObject({ connected: true, modify_permission_granted: true, send_permission_granted: true });
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it("reads and disconnects through the private agent once the hub says it holds no credential", async () => {
    apiFetch.mockResolvedValue(shared({ private_agent_required: true }));
    privateStatus.mockResolvedValue({ connectorId: "calendar", status: "connected", accessLevel: "manage", capabilities: { read: true, manage: true } });
    const status = await GoogleCalendarService.status("token", "custody-owner");
    expect(status).toMatchObject({ connected: true, status: "connected", access_level: "manage", private_agent_required: true });
    // Later reads across both Calendar and Mail stay with the agent without asking the hub again.
    privateStatus.mockResolvedValue({ connectorId: "calendar", status: "absent", accessLevel: null, capabilities: { read: false, manage: false } });
    // An older agent states that it has no account list, so it holds one login and can remove it as a whole.
    expect(status.account_list).toBe("legacy");
    await GoogleCalendarService.disconnect("token", "custody-owner", "default", calendarDisconnectReview(status, "default"));
    expect(disconnectPrivate).toHaveBeenCalledWith("calendar");
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });

  it("switches Mail status and disconnect to the private agent when the hub reports private_agent_required", async () => {
    session.ownerId = "mail-transitioned-owner";
    apiFetch.mockResolvedValueOnce(Response.json({
      configured: true,
      connected: false,
      status: "disconnected",
      scope_csv: "",
      private_agent_required: true,
    }));
    privateStatus.mockResolvedValueOnce({
      connectorId: "gmail",
      status: "connected",
      accessLevel: "manage",
      capabilities: { read: true, manage: true },
    });

    const mail = await GmailReceiptsService.getStatus({ idToken: "token", userId: "mail-transitioned-owner", force: true });
    expect(mail).toMatchObject({ connected: true, private_agent_required: true, modify_permission_granted: true });
    expect(apiFetch).toHaveBeenCalledTimes(1);

    privateStatus.mockResolvedValueOnce({
      connectorId: "gmail",
      status: "absent",
      accessLevel: null,
      capabilities: { read: false, manage: false },
    });
    await GmailReceiptsService.disconnect({ idToken: "token", userId: "mail-transitioned-owner" });
    expect(disconnectPrivate).toHaveBeenCalledWith("gmail");
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });

  it.each([1, 2, 3, 4])("keeps all %i identities visible and gates legacy availability", async count => {
    const accounts = Array.from({ length: count }, (_, i) => ({
      account_id: i ? String(i) : "default", status: "complete", connection_status: "connected",
      events: [], free_windows: [], unreadable_calendars: [],
    }));
    const params = { firebaseIdToken: "token", date: "2030-01-01", timeZone: "UTC", durationMinutes: 30 as const };
    apiFetch.mockResolvedValueOnce(shared({ accounts, account_limit: 5 }));
    const status = await GoogleCalendarService.status("token", "custody-owner");
    expect(status.account_limit).toBe(3);
    expect(Boolean(status.over_limit)).toBe(count > 3);
    apiFetch.mockResolvedValueOnce(Response.json({
      accounts, date: params.date, time_zone: params.timeZone, complete: true, conflicts: [],
      shared_free_windows: [{ start_at: "2030-01-01T09:00:00Z", end_at: "2030-01-01T10:00:00Z" }],
    }));
    const board = await GoogleCalendarService.boardDay(params);
    expect(board.accounts).toHaveLength(count);
    expect(board.complete).toBe(count <= 3);
    expect(board.shared_free_windows).toHaveLength(count <= 3 ? 1 : 0);
  });

  it("names the connected account and its calendar-list access from the agent's own answer", async () => {
    const status = await becomePrivateOwner();
    expect(status).toMatchObject({
      connected: true, google_email: "owner@example.com", calendar_list_access: true, account_limit: 1, private_agent_required: true,
      accounts: [{ account_id: "default", google_email: "owner@example.com", connected: true, status: "connected", calendar_list_access: true }],
    });
    privateStatus.mockResolvedValue({ connectorId: "calendar", status: "absent", accessLevel: null, capabilities: { read: false, manage: false } });
    expect(await GoogleCalendarService.status("token", "custody-owner")).toMatchObject({ connected: false, accounts: [] });
  });

  describe("when the agent lists every Calendar login it holds", () => {
    const login = (index: number, extra: object = {}) => ({
      connectorId: "calendar", accountId: String(index).padStart(32, "a"), email: `person${index}@example.com`, provider: "google", status: "connected",
      isDefault: index === 0, accessLevel: "manage", capabilities: { read: true, manage: true, calendarList: true },
      credentialId: `0000000${index}-2222-4333-8444-555555555555`, ...extra,
    });

    it("names all of them, with the primary as default and the rest by their own id, and admits three", async () => {
      privateAccounts.mockResolvedValue([login(0), login(1)]);
      const status = await becomePrivateOwner();
      expect(status.accounts).toEqual([
        expect.objectContaining({ account_id: "default", google_email: "person0@example.com", connected: true, status: "connected" }),
        expect.objectContaining({ account_id: login(1).accountId, google_email: "person1@example.com", connected: true }),
      ]);
      // The extra login is no longer "not checked", and the board may offer a third account.
      expect(status).toMatchObject({ account_limit: 3, private_agent_required: true });
      expect(status.unsupported_account_count).toBeUndefined();
      expect(status.over_limit).toBeUndefined();
    });

    it("shows a signed-out login as needing sign-in, and four logins as over the limit", async () => {
      privateAccounts.mockResolvedValue([login(0), login(1, { status: "needs_reauth", accessLevel: null, capabilities: { read: false, manage: false } }), login(2), login(3)]);
      const status = await becomePrivateOwner();
      expect(status.accounts?.[1]).toMatchObject({ connected: false, status: "needs_reauth" });
      expect(status).toMatchObject({ over_limit: true, reason_code: "account_cap_exceeded" });
    });

    it("keeps reporting the extra logins as not checked when the agent cannot list them", async () => {
      privateStatus.mockResolvedValue({ ...connected, unsupportedAccountCount: 1 });
      apiFetch.mockResolvedValueOnce(shared({ private_agent_required: true }));
      const status = await GoogleCalendarService.status("token", "custody-owner");
      expect(status).toMatchObject({ account_limit: 1, unsupported_account_count: 1, reason_code: "calendar_account_unavailable" });
      expect(status.accounts).toHaveLength(1);
    });

    it("disconnects the named login on the agent with its own credential, and never another", async () => {
      privateAccounts.mockResolvedValue([login(0), login(1)]);
      disconnectAccount.mockResolvedValue({ disconnected: true, providerRevoked: true });
      await becomePrivateOwner();
      await GoogleCalendarService.disconnect("token", "custody-owner", login(1).accountId);
      expect(disconnectAccount).toHaveBeenCalledOnce();
      expect(disconnectAccount).toHaveBeenCalledWith("calendar", login(1).accountId, login(1).credentialId);
      // The primary is `default` on the board; the agent knows it by its own id.
      disconnectAccount.mockClear();
      await GoogleCalendarService.disconnect("token", "custody-owner", "default");
      expect(disconnectAccount).toHaveBeenCalledWith("calendar", login(0).accountId, login(0).credentialId);
      // An account the agent does not hold is refused, and nothing is disconnected.
      disconnectAccount.mockClear();
      await expect(GoogleCalendarService.disconnect("token", "custody-owner", "f".repeat(32))).rejects.toMatchObject({ reasonCode: "calendar_account_unavailable" });
      expect(disconnectAccount).not.toHaveBeenCalled();
      expect(disconnectPrivate).not.toHaveBeenCalled();
    });

    it("never treats a failed account list as a single login, so nothing is removed on a guess", async () => {
      privateAccounts.mockResolvedValue([login(0), login(1)]);
      const status = await becomePrivateOwner();
      expect(status.account_list).toBe("listed");
      const review = calendarDisconnectReview(status, "default");
      // The list read fails after the owner has reviewed the primary of two logins: nothing is removed, not even as a whole.
      privateAccounts.mockRejectedValue(new Error("Your private agent could not load your calendar accounts. Update your agent if this continues."));
      await expect(GoogleCalendarService.disconnect("token", "custody-owner", "default", review)).rejects.toMatchObject({ reasonCode: "calendar_account_unverified" });
      await expect(GoogleCalendarService.disconnect("token", "custody-owner", "default")).rejects.toMatchObject({ reasonCode: "calendar_account_unverified" });
      expect(disconnectAccount).not.toHaveBeenCalled();
      expect(disconnectPrivate).not.toHaveBeenCalled();
      // A status read that failed the same way is reported as unavailable, not as a legacy agent.
      expect((await GoogleCalendarService.status("token", "custody-owner")).account_list).toBe("unavailable");
    });

    it("removes the reviewed login only, and asks again when the primary changed between review and confirmation", async () => {
      privateAccounts.mockResolvedValue([login(0), login(1)]);
      disconnectAccount.mockResolvedValue({ disconnected: true, providerRevoked: true });
      const reviewed = calendarDisconnectReview(await becomePrivateOwner(), "default");
      expect(reviewed).toMatchObject({ credentialId: login(0).credentialId, email: "person0@example.com", legacy: false });
      // Before the owner confirms, the second login becomes the primary.
      privateAccounts.mockResolvedValue([login(0, { isDefault: false }), login(1, { isDefault: true })]);
      await expect(GoogleCalendarService.disconnect("token", "custody-owner", "default", reviewed)).rejects.toMatchObject({ reasonCode: "calendar_connection_changed", status: 409 });
      expect(disconnectAccount).not.toHaveBeenCalled();
      expect(disconnectPrivate).not.toHaveBeenCalled();
      // The owner reviews the primary as it is now and confirms again: that login, and no other, is removed.
      const again = calendarDisconnectReview(await GoogleCalendarService.status("token", "custody-owner"), "default");
      expect(again).toMatchObject({ credentialId: login(1).credentialId, email: "person1@example.com" });
      await GoogleCalendarService.disconnect("token", "custody-owner", "default", again);
      expect(disconnectAccount).toHaveBeenCalledOnce();
      expect(disconnectAccount).toHaveBeenCalledWith("calendar", login(1).accountId, login(1).credentialId);
    });

    it("asks again when a named login was signed in again as a different connection or has gone", async () => {
      privateAccounts.mockResolvedValue([login(0), login(1)]);
      const reviewed = calendarDisconnectReview(await becomePrivateOwner(), login(1).accountId);
      privateAccounts.mockResolvedValue([login(0), login(1, { credentialId: "99999999-2222-4333-8444-555555555555" })]);
      await expect(GoogleCalendarService.disconnect("token", "custody-owner", login(1).accountId, reviewed)).rejects.toMatchObject({ reasonCode: "calendar_connection_changed" });
      privateAccounts.mockResolvedValue([login(0)]);
      await expect(GoogleCalendarService.disconnect("token", "custody-owner", login(1).accountId, reviewed)).rejects.toMatchObject({ reasonCode: "calendar_connection_changed" });
      expect(disconnectAccount).not.toHaveBeenCalled();
    });

    it("keeps legacy single-login removal to an agent that says it has no list and holds no other login", async () => {
      const reviewed = calendarDisconnectReview(await becomePrivateOwner(), "default");
      expect(reviewed).toMatchObject({ credentialId: null, legacy: true });
      // The agent reports another login it cannot list: the connector-wide removal is refused.
      privateStatus.mockResolvedValue({ ...connected, unsupportedAccountCount: 1 });
      await expect(GoogleCalendarService.disconnect("token", "custody-owner", "default", reviewed)).rejects.toMatchObject({ reasonCode: "calendar_account_unavailable" });
      // A different owner address than the one reviewed is a different login.
      privateStatus.mockResolvedValue({ ...connected, accountEmail: "someone-else@example.com" });
      await expect(GoogleCalendarService.disconnect("token", "custody-owner", "default", reviewed)).rejects.toMatchObject({ reasonCode: "calendar_connection_changed" });
      // The agent that listed a login at review time and now cannot list at all has changed under the owner.
      privateAccounts.mockResolvedValue([login(0), login(1)]);
      const listed = calendarDisconnectReview(await GoogleCalendarService.status("token", "custody-owner"), "default");
      privateAccounts.mockRejectedValue(new PrivateGoogleAccountListUnsupportedError("calendar"));
      await expect(GoogleCalendarService.disconnect("token", "custody-owner", "default", listed)).rejects.toMatchObject({ reasonCode: "calendar_connection_changed" });
      // A named login cannot be removed through the connector-wide path.
      await expect(GoogleCalendarService.disconnect("token", "custody-owner", login(1).accountId, listed)).rejects.toMatchObject({ reasonCode: "calendar_account_unavailable" });
      expect(disconnectPrivate).not.toHaveBeenCalled();
      expect(disconnectAccount).not.toHaveBeenCalled();
    });
  });

  it("keeps the shared connection for an owner whose Google the hub holds", async () => {
    session.ownerId = "shared-owner";
    apiFetch.mockResolvedValue(shared({ connected: true, status: "connected" }));
    const status = await GoogleCalendarService.status("token", "shared-owner");
    expect(status).toMatchObject({ connected: true });
    expect(status.private_agent_required).toBeUndefined();
    expect(privateStatus).not.toHaveBeenCalled();
  });

  it("loads the day's meetings from the agent, not the hub, and validates the answer like the hub's", async () => {
    await becomePrivateOwner();
    apiFetch.mockClear();
    ownerPodRequest.mockResolvedValue(Response.json({
      events: [{ id: "a".repeat(64), title: "Planning", start: { dateTime: "2026-12-05T10:00:00Z" }, end: { dateTime: "2026-12-05T10:30:00Z" }, calendar_id: "owner@example.com" }],
      date: "2026-12-05", time_zone: "UTC", calendars: [source], unreadable_calendars: [], calendar_options: [source],
    }));
    const day = await GoogleCalendarService.today({ ...auth, date: "2026-12-05", timeZone: "UTC" });
    expect(day.events).toHaveLength(1);
    expect(ownerPodRequest).toHaveBeenCalledTimes(1);
    const [path, init] = ownerPodRequest.mock.calls[0];
    expect(path).toBe("calendar/schedule/today");
    expect(init).toMatchObject({ method: "POST" });
    expect(JSON.parse(init.body)).toEqual({ date: "2026-12-05", time_zone: "UTC" });
    expect(apiFetch).not.toHaveBeenCalled();

    ownerPodRequest.mockResolvedValue(Response.json({ events: [], date: "2026-12-06", time_zone: "UTC", calendars: [source], unreadable_calendars: [] }));
    await expect(GoogleCalendarService.today({ ...auth, date: "2026-12-05", timeZone: "UTC" })).rejects.toMatchObject({ reasonCode: "calendar_invalid_response" });
  });

  it("checks free time on the agent with the owner's calendar selection", async () => {
    await becomePrivateOwner();
    apiFetch.mockClear();
    const date = "2026-12-05";
    ownerPodRequest.mockResolvedValue(Response.json({
      windows: [{ start_at: "2026-12-05T00:00:00Z", end_at: "2026-12-05T10:00:00Z", duration_minutes: 600 }],
      full_count: 1, requested_duration_minutes: 30, time_zone: "UTC", date,
      time_min: "2026-12-05T00:00:00Z", time_max: "2026-12-06T00:00:00Z", calendars: [source], calendar_options: [source],
    }));
    const result = await GoogleCalendarService.availability({
      ...auth, date, timeZone: "UTC", startTime: "00:00", endTime: "24:00", durationMinutes: 30, calendarOverrides: { "holiday@group.v.calendar.google.com": false },
    });
    expect(result.full_count).toBe(1);
    const [path, init] = ownerPodRequest.mock.calls[0];
    expect(path).toBe("calendar/schedule/availability");
    expect(JSON.parse(init.body)).toMatchObject({ date, time_zone: "UTC", duration_minutes: 30, calendar_overrides: { "holiday@group.v.calendar.google.com": false } });
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it("keeps the agent's recovery reason so a missing calendar-list grant asks for permission, not a new login", async () => {
    await becomePrivateOwner();
    ownerPodRequest.mockResolvedValue(Response.json({ detail: { code: "CALENDAR_LIST_PERMISSION_REQUIRED", reason_code: "calendar_list_permission_required", message: "Allow Calendar list access." } }, { status: 409 }));
    const failure = await GoogleCalendarService.today({ ...auth, date: "2026-12-05", timeZone: "UTC" }).catch(error => error);
    expect(failure).toBeInstanceOf(GoogleCalendarError);
    expect(failure).toMatchObject({ reasonCode: "calendar_list_permission_required", status: 409, recovery: "permission" });
  });

  it("says plainly that Invitations and the board are not on the private agent yet instead of asking to connect again", async () => {
    await becomePrivateOwner();
    apiFetch.mockClear();
    await expect(GoogleCalendarService.invitations({ ...auth, timeZone: "UTC" })).rejects.toBeInstanceOf(PrivateGoogleUnsupportedError);
    await expect(GoogleCalendarService.boardDay({ ...auth, date: "2026-12-05", timeZone: "UTC", durationMinutes: 30 })).rejects.toBeInstanceOf(PrivateGoogleUnsupportedError);
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it("still reads the day from the hub for an owner whose Google the hub holds", async () => {
    session.ownerId = "shared-owner";
    apiFetch.mockResolvedValue(Response.json({ events: [], date: "2026-12-05", time_zone: "UTC", calendars: [source], unreadable_calendars: [] }));
    await GoogleCalendarService.today({ ...auth, date: "2026-12-05", timeZone: "UTC" });
    expect(apiFetch).toHaveBeenCalledWith("/api/one/calendar/schedule/today", expect.anything());
    expect(ownerPodRequest).not.toHaveBeenCalled();
  });

  it("decides the routing once at the status read, so Schedule reads add no hosting request", async () => {
    session.ownerId = "routed-owner";
    apiFetch.mockResolvedValue(shared({ connected: true, status: "connected" }));
    await GoogleCalendarService.status("token", "routed-owner");
    expect(routingRead).toHaveBeenCalledTimes(1);
    apiFetch.mockImplementation(async () => Response.json({ events: [], date: "2026-12-05", time_zone: "UTC", calendars: [source], unreadable_calendars: [] }));
    for (let read = 0; read < 3; read += 1) await GoogleCalendarService.today({ ...auth, date: "2026-12-05", timeZone: "UTC" });
    expect(routingRead).toHaveBeenCalledTimes(1);
  });

  it("follows a hosting change at the next status read", async () => {
    session.ownerId = "moving-owner";
    apiFetch.mockResolvedValue(shared({ connected: true, status: "connected" }));
    await GoogleCalendarService.status("token", "moving-owner");
    routingRead.mockResolvedValue(true);
    privateStatus.mockResolvedValue(connected);
    await GoogleCalendarService.status("token", "moving-owner");
    ownerPodRequest.mockResolvedValue(Response.json({ events: [], date: "2026-12-05", time_zone: "UTC", calendars: [source], unreadable_calendars: [] }));
    await GoogleCalendarService.today({ ...auth, date: "2026-12-05", timeZone: "UTC" });
    expect(ownerPodRequest).toHaveBeenCalledTimes(1);
  });

  it("decides once for a read that runs before any status, and a failed decision keeps the hub path", async () => {
    session.ownerId = "early-owner";
    apiFetch.mockImplementation(async () => Response.json({ events: [], date: "2026-12-05", time_zone: "UTC", calendars: [source], unreadable_calendars: [] }));
    await GoogleCalendarService.today({ ...auth, date: "2026-12-05", timeZone: "UTC" });
    await GoogleCalendarService.today({ ...auth, date: "2026-12-05", timeZone: "UTC" });
    expect(routingRead).toHaveBeenCalledTimes(1);

    session.ownerId = "switching-owner";
    routingRead.mockRejectedValueOnce(new Error("PRIVATE_AGENT_SIGN_IN_REQUIRED"));
    await GoogleCalendarService.today({ ...auth, date: "2026-12-05", timeZone: "UTC" });
    expect(apiFetch).toHaveBeenLastCalledWith("/api/one/calendar/schedule/today", expect.anything());
    expect(ownerPodRequest).not.toHaveBeenCalled();
  });

  it("reads a private owner's change feed from their agent, with no account selector and never from the hub", async () => {
    await becomePrivateOwner();
    apiFetch.mockClear();
    ownerPodRequest.mockImplementation(async () => Response.json({ sync: { state: "ready", changed: 1, full: false }, change_seq: 5, changes: [], complete: true }));
    await expect(GoogleCalendarService.sync({ firebaseIdToken: "token", sinceSeq: 3, accountId: "work" })).rejects.toMatchObject({ reasonCode: "calendar_account_unavailable" });
    expect(ownerPodRequest).not.toHaveBeenCalled();
    const result = await GoogleCalendarService.sync({ firebaseIdToken: "token", sinceSeq: 3, accountId: "default" });
    expect(result.change_seq).toBe(5);
    const [path, init] = ownerPodRequest.mock.calls[0];
    expect(path).toBe("calendar/sync");
    expect(init).toMatchObject({ method: "POST" });
    expect(JSON.parse(init.body)).toEqual({ since_seq: 3, run: true });
    expect(apiFetch).not.toHaveBeenCalled();
    ownerPodRequest.mockImplementation(async () => Response.json({ sync: null, change_seq: "5", changes: [], complete: true }));
    await expect(GoogleCalendarService.sync({ firebaseIdToken: "token", sinceSeq: 0, run: false })).rejects.toMatchObject({ reasonCode: "calendar_invalid_response" });
  });

  it("still reads a shared owner's change feed from the hub", async () => {
    session.ownerId = "shared-owner";
    apiFetch.mockImplementation(async () => Response.json({ sync: null, change_seq: 2, changes: [], complete: true }));
    await GoogleCalendarService.sync({ firebaseIdToken: "token", sinceSeq: 0, run: false });
    expect(apiFetch).toHaveBeenCalledWith("/api/one/calendar/sync", expect.anything());
    expect(ownerPodRequest).not.toHaveBeenCalled();
  });
});
