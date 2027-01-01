import { act, renderHook } from "@testing-library/react";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vitest";
import { usePuppyConversations } from "@/lib/agent/puppy-conversations";

describe("Puppy workspace conversation ownership", () => {
  it("opens a single retained chat on activation and recovers after its last deletion", () => {
    const { result, rerender } = renderHook(
      ({ active, owner }) => usePuppyConversations(owner, active),
      { initialProps: { active: false, owner: "owner-a" as string | null }, wrapper: StrictMode },
    );
    expect(result.current.conversations).toEqual([]);
    rerender({ active: true, owner: "owner-a" });
    const first = result.current.activeId!;
    expect(result.current.conversations).toHaveLength(1);
    rerender({ active: false, owner: "owner-a" });
    rerender({ active: true, owner: "owner-a" });
    expect(result.current.activeId).toBe(first);
    expect(result.current.conversations).toHaveLength(1);
    act(() => result.current.remove(first));
    expect(result.current.activeId).not.toBe(first);
    expect(result.current.conversations).toHaveLength(1);
    rerender({ active: true, owner: null });
    expect(result.current.conversations).toEqual([]);
  });

  it("creates, selects, renames and deletes independently without browser persistence", () => {
    const write = vi.spyOn(Storage.prototype, "setItem");
    const { result } = renderHook(() => usePuppyConversations("owner-a"));
    act(() => result.current.create());
    const first = result.current.activeId!;
    act(() => result.current.create());
    const second = result.current.activeId!;
    expect(second).not.toBe(first);
    act(() => result.current.select(first));
    act(() => result.current.rename(first, "Example conversation"));
    expect(
      result.current.conversations.find((c) => c.id === first)?.title,
    ).toBe("Example conversation");
    act(() => result.current.remove(first));
    expect(result.current.activeId).toBe(second);
    expect(result.current.conversations).toHaveLength(1);
    expect(write).not.toHaveBeenCalled();
    write.mockRestore();
  });

  it("clears on owner change and sign-out and rejects old-owner callbacks", () => {
    const { result, rerender } = renderHook(
      ({ owner }: { owner: string | null }) => usePuppyConversations(owner),
      { initialProps: { owner: "owner-a" as string | null } },
    );
    act(() => result.current.create());
    const oldCreate = result.current.create;
    rerender({ owner: "owner-b" });
    expect(result.current.conversations).toEqual([]);
    act(() => oldCreate());
    expect(result.current.conversations).toEqual([]);
    act(() => result.current.create());
    rerender({ owner: null });
    expect(result.current.activeId).toBeNull();
    expect(result.current.conversations).toEqual([]);
    act(() => result.current.create());
    expect(result.current.conversations).toEqual([]);
  });
});

it("restores the saved sidebar, keeps titles private and fences late reads on lock", async () => {
  const { waitFor } = await import("@testing-library/react");
  const service = await import("@/lib/services/puppy-history");
  const { snapshotVaultSessionEpoch } = await import("@/lib/vault/session-epoch");
  const epoch = snapshotVaultSessionEpoch();
  const row = { id: crypto.randomUUID(), revision: 2, message_count: 4, title: "Saved thread", status: "active" };
  const read = vi.spyOn(service, "puppyHistoryRequest").mockResolvedValue({ conversations: [row] });
  try {
    const { result, rerender } = renderHook(
      ({ owner }: { owner: string | null }) => usePuppyConversations(owner, true, owner ? "a".repeat(64) : null, epoch),
      { initialProps: { owner: "owner" as string | null } },
    );
    await waitFor(() => expect(result.current.activeId).toBe(row.id));
    expect(result.current.conversations).toEqual([row]);
    const old = result.current;
    read.mockResolvedValueOnce({ ...row, title: "Edited" });
    act(() => result.current.rename(row.id, "Edited"));
    await waitFor(() => expect(result.current.conversations[0]?.title).toBe("Edited"));
    expect(read.mock.calls[1][2]).toMatchObject({ method: "PATCH" });
    rerender({owner:null});
    act(() => old.saved(row));
    expect(result.current.conversations).toEqual([]);
  } finally { read.mockRestore(); }
});

it("ignores non-array responses and cached records without crashing", async () => {
  const { waitFor } = await import("@testing-library/react");
  const service = await import("@/lib/services/puppy-history");
  const cache = await import("@/lib/storage/encrypted-owner-ui-cache");
  const { snapshotVaultSessionEpoch } = await import("@/lib/vault/session-epoch");
  const epoch = snapshotVaultSessionEpoch();
  const readCache = vi.spyOn(cache, "readEncryptedOwnerUiRecord").mockResolvedValue({
    value: "not-an-array" as unknown as [],
    updatedAt: new Date().toISOString(),
  } as Awaited<ReturnType<typeof cache.readEncryptedOwnerUiRecord>>);
  const read = vi.spyOn(service, "puppyHistoryRequest").mockResolvedValue(
    {} as unknown as { conversations: [] },
  );
  try {
    const { result } = renderHook(
      () => usePuppyConversations("owner", true, "a".repeat(64), epoch),
    );
    await waitFor(() => expect(read).toHaveBeenCalledOnce());
    expect(readCache).toHaveBeenCalledOnce();
    expect(result.current.conversations).toEqual([]);
    expect(result.current.error).toBe("");
  } finally {
    read.mockRestore();
    readCache.mockRestore();
  }
});
