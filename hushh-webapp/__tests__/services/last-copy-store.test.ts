import { act, renderHook } from "@testing-library/react";
import { useSealedDisplay, useUnlockedDisplay } from "@/lib/cache/use-sealed-display";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Guards vault data: sealed screen copies come back only to their owner, only as old, and never after a lock or a removal. */
const disk = vi.hoisted(() => new Map<string, unknown>());
const settled = vi.hoisted(() => ({ value: true }));
vi.mock("@/lib/storage/encrypted-owner-ui-cache", () => ({
  readEncryptedOwnerUiRecord: vi.fn(async (p: { ownerId: string; vaultKey: string; namespace: string }) => {
    const value = disk.get(`${p.ownerId}|${p.vaultKey}|${p.namespace}`);
    return value === undefined ? null : { value: structuredClone(value) };
  }),
  writeEncryptedOwnerUiRecord: vi.fn(async (p: { ownerId: string; vaultKey: string; namespace: string; buildValue: () => unknown }) => {
    const value = p.buildValue();
    if (value !== null) disk.set(`${p.ownerId}|${p.vaultKey}|${p.namespace}`, structuredClone(value));
  }),
  deleteEncryptedOwnerUiRecords: vi.fn(async (ownerId: string, prefix: string, retain?: { has(name: string): boolean }) => {
    for (const key of disk.keys()) {
      const [owner, , namespace = ""] = key.split("|");
      if (owner === ownerId && namespace.startsWith(prefix) && !retain?.has(namespace)) disk.delete(key);
    }
    return true;
  }),
  settlePendingOwnerUiPurge: vi.fn(async () => settled.value),
}));

import { publishPendingAuthSessionIdentity, publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { deleteEncryptedOwnerUiRecords, readEncryptedOwnerUiRecord } from "@/lib/storage/encrypted-owner-ui-cache";
import { startLastCopies, stopLastCopies } from "@/lib/cache/last-copy-store";
import { CacheService } from "@/lib/services/cache-service";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const KEY = "goals_view_owner-a";
const cache = () => CacheService.getInstance();
const copies = () => [...disk.keys()].filter((key) => key.includes("last-copy.v1/"));
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
/** The app closed: memory is gone, the device keeps what was sealed. */
const restart = () => { stopLastCopies(); cache().clear(); };

describe("last copies", () => {
  beforeEach(() => { settled.value = true; disk.clear(); restart(); });
  afterEach(restart);

  it("paints the last copy after a restart but never answers a freshness check with it", async () => {
    await startLastCopies("owner-a", "key-a");
    cache().set(KEY, { goals: 3 });
    await flush();
    // Record names are stored unsealed, so a name must not say what the copy is.
    expect(copies()).toHaveLength(1);
    expect(copies()[0]).not.toContain(KEY);
    restart();
    await startLastCopies("owner-a", "key-a");
    expect(cache().peek(KEY)).toMatchObject({ data: { goals: 3 }, isStale: true });
    expect(cache().get(KEY)).toBeNull();
  });

  it("restores only an unlocked display copy and yields to live data, lock and owner change", async () => {
    const owner = "owner-a";
    const key = "adviser-client:synthetic-id";
    publishValidatedAuthSessionOwner(owner);
    const mount = (live: string[] | null) => renderHook(
      ({ value }) => useSealedDisplay(owner, key, value), { initialProps: { value: live } },
    );
    await startLastCopies(owner, "key-a");
    const first = mount(["first"]);
    await flush();
    expect(copies()).toHaveLength(1);
    expect(copies()[0]).not.toContain("synthetic-id");
    first.unmount();
    restart();
    const offline = mount(null);
    try {
      expect(offline.result.current).toBeNull();
      await act(() => startLastCopies(owner, "key-a"));
      expect(offline.result.current).toEqual(["first"]);
      offline.rerender({ value: ["new"] });
      offline.rerender({ value: null });
      expect(offline.result.current).toEqual(["new"]);
      act(() => advanceVaultSessionEpoch());
      expect(offline.result.current).toBeNull();
      await act(() => startLastCopies(owner, "key-a"));
      expect(offline.result.current).toBeNull();
      offline.rerender({ value: ["last"] });
      offline.rerender({ value: null });
      act(() => publishValidatedAuthSessionOwner("owner-b"));
      expect(offline.result.current).toBeNull();
    } finally {
      offline.unmount();
      publishValidatedAuthSessionOwner(null);
    }
  });

  it("keeps an unlocked-only display off the device and ends it with the unlock", async () => {
    const owner = "owner-a";
    publishValidatedAuthSessionOwner(owner);
    const mount = (live: string[] | null) => renderHook(
      ({ value }) => useUnlockedDisplay(owner, "circles", value), { initialProps: { value: live } },
    );
    await startLastCopies(owner, "key-a");
    mount(["family"]).unmount();
    await flush();
    expect(copies()).toHaveLength(0);
    const again = mount(null);
    try {
      expect(again.result.current).toEqual(["family"]);
      act(() => advanceVaultSessionEpoch());
      await act(() => startLastCopies(owner, "key-a"));
      expect(again.result.current).toBeNull();
    } finally {
      again.unmount();
      publishValidatedAuthSessionOwner(null);
    }
  });

  it("drops sealed market screens on lock without exposing tracked symbols in record names", async () => {
    const key = "kai_market_home_owner-a_v7-EXAMPLE_7_default";
    await startLastCopies("owner-a", "key-a");
    cache().set(key, { watchlist: [{ symbol: "EXAMPLE" }] });
    await flush();
    expect(copies()).toHaveLength(1);
    expect(copies()[0]).not.toContain("EXAMPLE");
    restart();
    await startLastCopies("owner-a", "key-a");
    expect(cache().peek(key)?.isStale).toBe(true);
    advanceVaultSessionEpoch();
    expect(cache().peek(key)).toBeNull();
    await startLastCopies("owner-a", "key-a");
    expect(cache().peek(key)).toBeNull();
  });

  it("restores Mail only for its owner and drops it on lock even during the next restore", async () => {
    const mail = "mail_overview_owner-a_inbox_account:grant:inbox";
    await startLastCopies("owner-a", "key-a");
    cache().set(mail, { rows: ["one"] });
    cache().set(KEY, { goals: 3 });
    await flush();
    restart();
    await startLastCopies("owner-b", "key-b");
    expect(cache().peek(mail)).toBeNull();
    restart();
    await startLastCopies("owner-a", "key-a");
    expect(cache().peek(mail)).toMatchObject({ data: { rows: ["one"] }, isStale: true });
    restart();
    const restoring = startLastCopies("owner-a", "key-a");
    advanceVaultSessionEpoch();
    await restoring;
    expect(cache().peek(mail)).toBeNull();
    await startLastCopies("owner-a", "key-a");
    expect(cache().peek(mail)).toBeNull();
    expect(cache().get(KEY)).toBeNull();
    expect(cache().peek(KEY)?.data).toEqual({ goals: 3 });
  });

  it.each([false, true])("keeps a second mailbox when the default needs sign-in, before restore: %s", async (cold) => {
    const { primeConnectorStatus, clearConnectorStatus } = await import("@/lib/profile/gmail-connector-store");
    const mail = "mail_overview_owner-a_inbox_second:grant:inbox";
    await startLastCopies("owner-a", "key-a");
    cache().set(mail, { rows: ["one"] });
    cache().set(KEY, { goals: 3 });
    await flush();
    expect(copies()).toHaveLength(2);
    if (cold) restart();
    primeConnectorStatus({ userId: "owner-a", source: "status", status: {
      configured: true, connected: false, status: "disconnected", needs_reauth: true, scope_csv: "",
      auto_sync_enabled: false, revoked: true, last_sync_status: "idle",
    } });
    clearConnectorStatus("owner-a");
    await flush();
    if (!cold) expect(cache().peek(mail)?.data).toEqual({ rows: ["one"] });
    expect(copies()).toHaveLength(2);
    restart();
    await startLastCopies("owner-a", "key-a");
    expect(cache().peek(mail)?.data).toEqual({ rows: ["one"] });
    expect(cache().peek(KEY)?.data).toEqual({ goals: 3 });
  });

  it.each([false, true])("purges Mail when identity leaves during restore, failed first delete: %s", async (failOnce) => {
    const mail = "mail_overview_owner-a_inbox_account:grant:inbox";
    const brief = "owner-a|key-a|mail.brief.v1/account/grant/";
    const other = "owner-b|key-b|mail.brief.v1/account/grant/";
    publishValidatedAuthSessionOwner("owner-a");
    try {
      await startLastCopies("owner-a", "key-a");
      cache().set(mail, { rows: ["one"] });
      cache().set(KEY, { goals: 3 });
      disk.set(brief, { title: "one" });
      disk.set(other, { title: "other" });
      restart();
      await startLastCopies("owner-a", "key-a");
      expect(cache().peek(mail)).not.toBeNull();
      expect(disk.has(brief)).toBe(true);
      restart();
      const restoring = startLastCopies("owner-a", "key-a");
      if (failOnce) vi.mocked(deleteEncryptedOwnerUiRecords).mockResolvedValueOnce(false);
      stopLastCopies();
      publishPendingAuthSessionIdentity("owner-a");
      if (failOnce) advanceVaultSessionEpoch();
      await restoring;
      await flush();
      if (!failOnce) {
        expect(disk.has(brief)).toBe(false);
        expect(copies()).toHaveLength(1);
      }
      publishValidatedAuthSessionOwner("owner-a");
      vi.mocked(readEncryptedOwnerUiRecord).mockClear();
      await startLastCopies("owner-a", "key-a");
      expect(cache().peek(mail)).toBeNull();
      expect(disk.has(brief)).toBe(false);
      expect(cache().peek(KEY)?.data).toEqual({ goals: 3 });
      expect(disk.has(other)).toBe(true);
      if (failOnce) {
        expect(vi.mocked(deleteEncryptedOwnerUiRecords).mock.invocationCallOrder.at(-2))
          .toBeLessThan(vi.mocked(readEncryptedOwnerUiRecord).mock.invocationCallOrder[0]!);
      }
    } finally {
      publishValidatedAuthSessionOwner(null);
      await flush();
    }
  });

  it("keeps other saved screens when Mail fills its share of the index", async () => {
    await startLastCopies("owner-a", "key-a");
    for (let i = 0; i < 110; i++) cache().set("mail_overview_owner-a_inbox_" + i, i);
    expect(copies()).toHaveLength(12);
    for (let i = 0; i < 90; i++) cache().set(KEY + "_" + i, i);
    expect(copies()).toHaveLength(96);
    expect(copies().filter((key) => key.includes("/mail/"))).toHaveLength(6);
    restart();
    await startLastCopies("owner-a", "key-a");
    expect(cache().peek(KEY + "_0")?.data).toBe(0);
    expect(cache().peek("mail_overview_owner-a_inbox_109")?.data).toBe(109);
  });

  it("gives nothing to another owner", async () => {
    await startLastCopies("owner-a", "key-a");
    cache().set(KEY, { goals: 3 });
    await flush();
    restart();
    await startLastCopies("owner-b", "key-b");
    expect(cache().peek(KEY)).toBeNull();
  });

  it("forgets a copy whose data was removed, and seals nothing after a lock", async () => {
    await startLastCopies("owner-a", "key-a");
    cache().set(KEY, { goals: 3 });
    await flush();
    cache().invalidate(KEY);
    await flush();
    expect(copies()).toEqual([]);
    advanceVaultSessionEpoch();
    cache().set(KEY, { goals: 4 });
    await flush();
    expect(copies()).toEqual([]);
  });

  it("keeps a removal that happens while the copies are still being read", async () => {
    await startLastCopies("owner-a", "key-a");
    cache().set(KEY, { goals: 3 });
    await flush();
    restart();
    const reading = startLastCopies("owner-a", "key-a");
    cache().invalidatePattern("goals_view_");
    await reading;
    expect(cache().peek(KEY)).toBeNull();
    restart();
    await startLastCopies("owner-a", "key-a");
    expect(cache().peek(KEY)).toBeNull();
    expect(copies()).toEqual([]);
  });

  it("removes a copy that memory no longer holds, and records nothing points to", async () => {
    await startLastCopies("owner-a", "key-a");
    cache().set(KEY, { goals: 3 });
    await flush();
    disk.set("owner-a|key-a|last-copy.v1/left-over", { at: 1, data: {} });
    cache().setMaxEntries(1);
    cache().set("other_owner-a", 1);
    cache().setMaxEntries(512);
    cache().invalidate(KEY);
    await flush();
    restart();
    await startLastCopies("owner-a", "key-a");
    expect(copies()).toEqual([]);
  });

  it("gives nothing back while an earlier sign-out is not fully deleted", async () => {
    await startLastCopies("owner-a", "key-a");
    cache().set(KEY, { goals: 3 });
    await flush();
    restart();
    settled.value = false;
    void startLastCopies("owner-a", "key-a");
    await flush();
    expect(cache().peek(KEY)).toBeNull();
  });

  it("does not give back what was removed when the vault locks before the copies are read", async () => {
    await startLastCopies("owner-a", "key-a");
    cache().set(KEY, { goals: 3 });
    await flush();
    restart();
    const reading = startLastCopies("owner-a", "key-a");
    cache().invalidate(KEY);
    advanceVaultSessionEpoch();
    stopLastCopies();
    await reading;
    await flush();
    await startLastCopies("owner-a", "key-a");
    expect(cache().peek(KEY)).toBeNull();
  });

  it("saves nothing until an unfinished sign-out is deleted, then saves the fresh data", async () => {
    settled.value = false;
    vi.useFakeTimers();
    try {
      const starting = startLastCopies("owner-a", "key-a");
      cache().set(KEY, { goals: 4 });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(copies()).toEqual([]);
      expect(cache().get(KEY)).toEqual({ goals: 4 });
      settled.value = true;
      await vi.advanceTimersByTimeAsync(15_000);
      await starting;
      expect(copies()).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  it("does not seal sessions, tokens, Location or data it cannot give back unchanged", async () => {
    await startLastCopies("owner-a", "key-a");
    cache().set("vault_status_owner-a", { unlocked: true });
    cache().set("one_location_state_owner-a", { receivedGrants: [] });
    cache().set(KEY, { when: new Date() });
    await flush();
    expect(copies()).toEqual([]);
  });
});
