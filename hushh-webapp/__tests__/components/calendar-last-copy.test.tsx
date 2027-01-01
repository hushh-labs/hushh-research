import { act, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

/**
 * Guards consent and vault data: the sealed copy of a calendar paints after a restart, never offers free
 * time or an action before a live read, and is gone from the device once the owner disconnects.
 */
const mocks = vi.hoisted(() => ({
  disk: new Map<string, unknown>(), apiFetch: vi.fn(), readDay: vi.fn(), readRange: vi.fn(), connected: vi.fn(),
  user: { uid: "owner", displayName: "Owner", getIdToken: async () => "firebase-token" },
}));
vi.mock("@/lib/storage/encrypted-owner-ui-cache", () => ({
  readEncryptedOwnerUiRecord: async (p: { ownerId: string; namespace: string }) => {
    const value = mocks.disk.get(`${p.ownerId}|${p.namespace}`);
    return value === undefined ? null : { value: structuredClone(value) };
  },
  writeEncryptedOwnerUiRecord: async (p: { ownerId: string; namespace: string; buildValue: () => unknown }) => {
    const value = p.buildValue();
    if (value !== null) mocks.disk.set(`${p.ownerId}|${p.namespace}`, structuredClone(value));
  },
  deleteEncryptedOwnerUiRecords: async (ownerId: string, namespace: string) => { mocks.disk.delete(`${ownerId}|${namespace}`); },
  settlePendingOwnerUiPurge: async () => true,
}));
vi.mock("@/lib/services/api-service", () => ({ ApiService: { apiFetch: mocks.apiFetch } }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: mocks.user, userId: "owner", loading: false }) }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({
  vaultKey: "key", vaultOwnerToken: null, getVaultKey: () => null, getVaultOwnerToken: () => null, retryOwnerTokenRenewal: vi.fn(),
}) }));
vi.mock("@/lib/one/connector-custody", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/one/connector-custody")>(),
  knownConnectorCustody: () => false, ownerUsesPrivateConnectorCustody: async () => false, sessionUsesPrivateConnectorCustody: async () => false,
}));
vi.mock("@/lib/calendar/calendar-schedule-reads", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/calendar/calendar-schedule-reads")>(),
  readScheduleDay: mocks.readDay, readScheduleRange: mocks.readRange, readScheduleBrief: async () => ({ suggestions: [] }),
}));
vi.mock("@/lib/mail/private-mail-session", () => ({ usePrivateMailSession: () => null, useMailOnScreen: vi.fn() }));
vi.mock("@/lib/calendar/use-calendar-hussh-people", () => ({ useCalendarHusshPeople: () => new Map() }));
vi.mock("@/lib/calendar/use-calendar-followup-startup", () => ({ useCalendarFollowupStartup: vi.fn() }));
vi.mock("@/lib/calendar/use-calendar-sync-feed", () => ({ useCalendarSyncFeed: vi.fn() }));
vi.mock("@/components/calendar/calendar-schedule-requests", () => ({ CalendarScheduleRequests: () => null, ScheduleRequestList: () => null }));
vi.mock("@/components/calendar/use-calendar-warmup", () => ({ useCalendarWarmup: vi.fn() }));
vi.mock("next/navigation", async importOriginal => ({
  ...await importOriginal<typeof import("next/navigation")>(), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), usePathname: () => "/one/calendar",
}));

import { CalendarAgentPage } from "@/components/calendar/calendar-agent-page";
import { startLastCopies, stopLastCopies } from "@/lib/cache/last-copy-store";
import { CacheService } from "@/lib/services/cache-service";
import { GoogleCalendarService } from "@/lib/services/google-calendar-service";

const account = { account_id: "default", google_email: "owner@example.com", status: "connected", connected: true, access_level: "manage", calendar_list_access: true, grant_generation: "1" };
const status = { configured: true, connected: true, status: "connected", access_level: "manage", google_email: "owner@example.com", scope_csv: "", calendar_list_access: true, accounts: [account] };
const gone = { ...status, connected: false, status: "disconnected", google_email: null, accounts: [] };
const response = (body: unknown) => ({ ok: true, status: 200, json: async () => structuredClone(body) });
const day = ({ date, timeZone }: { date: string; timeZone: string }) => {
  const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
  const meeting = (id: string, title: string) => ({ account_id: "default", id, calendar_id: "primary", title, start: { dateTime: at(30) }, end: { dateTime: at(60) }, organizer: { email: "host@example.com" }, can_decline: true });
  return {
    date, time_zone: timeZone, duration_minutes: 15, complete: true, conflicts_complete: true, conflicts: [], checked_at: at(0),
    shared_free_windows: [{ start_at: at(90), end_at: at(240) }],
    accounts: [{ account_id: "default", google_email: "owner@example.com", connection_status: "connected", status: "complete", free_windows: [], unreadable_calendars: [], events: [meeting("one", "Planning review"), meeting("two", "Client call")] }],
  };
};
// The first paint loads the whole page. A busy build machine needs more than the default second.
configure({ asyncUtilTimeout: 5_000 });
const cache = () => CacheService.getInstance();
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
/** The app closed: memory is gone, the device keeps what was sealed. */
const restart = () => { stopLastCopies(); cache().clear(); };
const calendarKeys = () => cache().getStats().keys.filter(key => key.startsWith("calendar_schedule_"));
const freeTime = () => within(screen.getByRole("region", { name: "Free time" }));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 9, 21, 12, 0));
  mocks.disk.clear(); restart();
  mocks.readRange.mockRejectedValue(new Error("Not needed here."));
});
afterEach(() => { restart(); vi.useRealTimers(); });

it("paints the last day after a restart without free time or actions, and forgets it on disconnect", async () => {
  await startLastCopies("owner", "key");
  mocks.apiFetch.mockImplementation(async () => response(status));
  mocks.readDay.mockImplementation(async params => day(params));
  const first = render(<CalendarAgentPage />);
  expect((await screen.findAllByRole("button", { name: /^Planning review/ })).length).toBeGreaterThan(0);
  await flush();
  first.unmount();
  restart();

  // Relaunch: the page is open before the vault gives the copy back, and the server has not answered.
  let failStatus!: () => void, answerStatus!: () => void, answerDay!: () => void;
  mocks.apiFetch.mockImplementation(() => new Promise((resolve, reject) => { failStatus = () => reject(new Error("Offline")); answerStatus = () => resolve(response(status)); }));
  mocks.readDay.mockImplementation(params => new Promise(resolve => { answerDay = () => resolve(day(params)); }));
  render(<CalendarAgentPage onConnectionStateChange={mocks.connected} />);
  expect(screen.queryByRole("button", { name: /^Planning review/ })).toBeNull();
  await act(async () => { await startLastCopies("owner", "key"); });
  expect((await screen.findAllByRole("button", { name: /^Planning review/ })).length).toBeGreaterThan(0);
  expect(screen.queryByLabelText("Checking all connected calendars")).toBeNull();
  expect(screen.getByRole("button", { name: "Add" })).toBeDisabled();
  expect(screen.queryByRole("button", { name: "Keep only this: Planning review" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Find free time/ }));
  expect(freeTime().getByText("Checking free time")).toBeInTheDocument();
  expect(document.querySelector("[data-opening]")).toBeNull();
  expect(mocks.connected).not.toHaveBeenCalledWith(true);

  // A failed check is said on the page; the copy stays and its actions stay off.
  await act(async () => { failStatus(); });
  expect(screen.getByRole("alert")).toHaveTextContent("Calendar connection couldn’t load");
  expect(screen.getAllByRole("button", { name: /^Planning review/ }).length).toBeGreaterThan(0);
  expect(screen.getByRole("button", { name: "Add" })).toBeDisabled();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Try again" })); });
  await act(async () => { answerStatus(); });
  // The connection is confirmed, the day is not: still no free time.
  expect(mocks.connected).toHaveBeenLastCalledWith(true);
  expect(document.querySelector("[data-opening]")).toBeNull();
  await act(async () => { answerDay(); });
  await waitFor(() => expect(document.querySelector("[data-opening]")).not.toBeNull());
  expect(screen.getByRole("button", { name: "Add" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "Keep only this: Planning review" })).toBeEnabled();
  await flush();
  expect(calendarKeys().length).toBeGreaterThan(1);

  mocks.apiFetch.mockImplementation(async () => response(gone));
  mocks.readDay.mockImplementation(() => new Promise(() => undefined));
  await act(async () => { await GoogleCalendarService.disconnect("firebase-token", "owner"); });
  expect(calendarKeys()).toEqual([]);
  await flush();
  restart();
  await startLastCopies("owner", "key");
  expect(calendarKeys()).toEqual([]);
});
