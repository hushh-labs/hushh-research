import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ status: vi.fn(), list: vi.fn() }));
vi.mock("@/lib/services/calendar-followups-service", () => ({ CalendarFollowupsService: { status: mocks.status, list: mocks.list } }));
vi.mock("@/lib/auth/session-owner", () => ({
  snapshotValidatedAuthSessionOwner: () => ({ userId: "owner", generation: 1 }),
  isValidatedAuthSessionOwnerCurrent: () => true,
  subscribeAuthSessionGeneration: () => () => undefined,
  getAuthSessionGeneration: () => 1,
}));

import { invalidateMailActions } from "@/lib/calendar/calendar-followup-resource";
import { recentMailActions } from "@/lib/calendar/calendar-mail-actions";
import { CacheService } from "@/lib/services/cache-service";
import { PRIVATE_GOOGLE_CONNECTOR_CHANGED, PRIVATE_MAIL_GRANTS_CHANGED } from "@/lib/services/private-google-connections";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const read = (force = false, grant = "login-a") =>
  recentMailActions("owner", "default", grant, async () => "token", "2026-12-25", new AbortController().signal, force);

describe("remembered email requests", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    CacheService.getInstance().clear();
    mocks.status.mockResolvedValue({ mail_connected: true, monitoring_enabled: true, scan_state: "complete" });
    mocks.list.mockResolvedValue({ conversations: [], next_offset: null });
  });

  it("shares one read, reuses it, and reads again after a change or when forced", async () => {
    await Promise.all([read(), read()]);
    await read();
    expect(mocks.list).toHaveBeenCalledTimes(1);

    invalidateMailActions("owner");
    await read();
    expect(mocks.list).toHaveBeenCalledTimes(2);

    await read(true);
    expect(mocks.list).toHaveBeenCalledTimes(3);
  });

  it("never remembers a partial answer, or one a change overtook", async () => {
    mocks.list.mockRejectedValueOnce(new Error("Gmail did not answer"));
    expect((await read()).partial).toBe(true);
    await read();
    expect(mocks.list).toHaveBeenCalledTimes(2);

    CacheService.getInstance().clear();
    mocks.list.mockImplementationOnce(async () => { invalidateMailActions("owner"); return { conversations: [], next_offset: null }; });
    await expect(read()).rejects.toMatchObject({ name: "AbortError" });
    await read();
    expect(mocks.list).toHaveBeenCalledTimes(4);
  });

  it("forgets on a lock or a connector change, and rejects a read they overtook", async () => {
    await read();
    for (const change of [
      () => advanceVaultSessionEpoch(),
      () => window.dispatchEvent(new Event(PRIVATE_GOOGLE_CONNECTOR_CHANGED)),
      () => window.dispatchEvent(new Event(PRIVATE_MAIL_GRANTS_CHANGED)),
    ]) {
      const before = mocks.list.mock.calls.length;
      change();
      await read();
      expect(mocks.list).toHaveBeenCalledTimes(before + 1);
    }

    mocks.list.mockImplementationOnce(async () => { advanceVaultSessionEpoch(); return { conversations: [], next_offset: null }; });
    await expect(read(true)).rejects.toMatchObject({ name: "AbortError" });
  });

  it("never hands a later reader the answer to a read that started before a change", async () => {
    const titled = (subject: string) => ({ next_offset: null, conversations: [{ id: "c1", subject, active_count: 1, preview_requests: [
      { id: "r1", title: "Send it", state: "pending", bucket: "today", responsibility: "you" },
    ] }] });
    for (const change of [
      () => invalidateMailActions("owner"),
      () => window.dispatchEvent(new Event(PRIVATE_MAIL_GRANTS_CHANGED)),
    ]) {
      CacheService.getInstance().clear();
      mocks.list.mockReset();
      mocks.status.mockClear();
      let answer!: (value: unknown) => void;
      mocks.list.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
      mocks.list.mockResolvedValue(titled("After the change"));

      const older = read();
      await vi.waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(1));
      change();
      // Asked while the older read is still on its way: it reads again, status included.
      const later = await read();
      answer(titled("Before the change"));

      expect(later.titles).toEqual({ "mail:default:r1": "After the change" });
      expect(mocks.status).toHaveBeenCalledTimes(2);
      await expect(older).rejects.toMatchObject({ name: "AbortError" });
      expect((await read()).titles).toEqual(later.titles);
    }
  });

  it("reads again for the same account slot once a different login is connected", async () => {
    await read(false, "login-a");
    await read(false, "login-b");
    await read(false, "login-b");
    expect(mocks.list).toHaveBeenCalledTimes(2);
  });
});
