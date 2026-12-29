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
