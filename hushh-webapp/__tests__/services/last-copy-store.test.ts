import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Guards vault data: sealed screen copies come back only to their owner, only as old, and never after a lock or a removal. */
const disk = vi.hoisted(() => new Map<string, unknown>());
vi.mock("@/lib/storage/encrypted-owner-ui-cache", () => ({
  readEncryptedOwnerUiRecord: vi.fn(async (p: { ownerId: string; vaultKey: string; namespace: string }) => {
    const value = disk.get(`${p.ownerId}|${p.vaultKey}|${p.namespace}`);
    return value === undefined ? null : { value: structuredClone(value) };
  }),
  writeEncryptedOwnerUiRecord: vi.fn(async (p: { ownerId: string; vaultKey: string; namespace: string; buildValue: () => unknown }) => {
    const value = p.buildValue();
    if (value !== null) disk.set(`${p.ownerId}|${p.vaultKey}|${p.namespace}`, structuredClone(value));
  }),
  deleteEncryptedOwnerUiRecords: vi.fn(async (ownerId: string, namespace: string) => {
    for (const key of disk.keys()) if (key.startsWith(`${ownerId}|`) && key.endsWith(`|${namespace}`)) disk.delete(key);
  }),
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
  beforeEach(() => { disk.clear(); restart(); });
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

  it("does not seal sessions, tokens, Location or data it cannot give back unchanged", async () => {
    await startLastCopies("owner-a", "key-a");
    cache().set("vault_status_owner-a", { unlocked: true });
    cache().set("one_location_state_owner-a", { receivedGrants: [] });
    cache().set(KEY, { when: new Date() });
    await flush();
    expect(copies()).toEqual([]);
  });
});
