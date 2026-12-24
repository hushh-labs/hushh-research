import { describe, expect, it } from "vitest";

import { calendarConnection } from "@/lib/calendar/calendar-account-status";
import type { GoogleCalendarStatus } from "@/lib/services/google-calendar-service";

const login = (account_id: string, works: boolean) => ({
  account_id, google_email: `${account_id}@example.test`, connected: works,
  status: works ? "connected" as const : "needs_reauth" as const, access_level: null, calendar_list_access: false,
});
const status = (main: "connected" | "needs_reauth" | "disconnected", accounts?: ReturnType<typeof login>[]) => ({
  configured: true, connected: main === "connected", status: main, scope_csv: "", google_email: "default@example.test",
  ...(accounts ? { accounts } : {}),
}) as GoogleCalendarStatus;

describe("calendarConnection", () => {
  it.each([
    ["one healthy account", status("connected", [login("default", true)]), true, false, null],
    ["main lapsed, second works", status("needs_reauth", [login("default", false), login("b", true)]), true, false, "default@example.test needs reconnecting"],
    ["second lapsed, main works", status("connected", [login("default", true), login("b", false)]), true, false, "b@example.test needs reconnecting"],
    ["two lapsed, one works", status("needs_reauth", [login("default", false), login("b", false), login("c", true)]), true, false, "2 accounts need reconnecting"],
    ["main removed, second lapsed", status("disconnected", [login("b", false)]), false, true, null],
    ["all lapsed", status("needs_reauth", [login("default", false), login("b", false)]), false, true, null],
    ["lapsed without an account list", status("needs_reauth"), false, true, null],
    ["nothing connected", status("disconnected", []), false, false, null],
    ["not loaded", null, false, false, null],
  ] as const)("%s", (_name, value, connected, needsReconnect, lapsedNote) => {
    expect(calendarConnection(value)).toMatchObject({ connected, needsReconnect, lapsedNote });
  });

  it("names the account that works, not the lapsed main one", () => {
    expect(calendarConnection(status("needs_reauth", [login("default", false), login("b", true)])).email).toBe("b@example.test");
  });
});
