import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMemoryPages } from "@/lib/pkm/use-memory-pages";

const store = vi.hoisted(() => ({
  documents: new Map<string, string>(),
  listeners: new Map<string, () => void>(),
  load: vi.fn(),
}));

vi.mock("@/lib/pkm/markdown-memory", () => ({
  loadMarkdownMemory: store.load,
  peekMarkdownMemory: (id: string) => store.documents.has(id)
    ? { markdown: store.documents.get(id) }
    : null,
  subscribeMarkdownMemory: (id: string, notify: () => void) => {
    store.listeners.set(id, notify);
    return () => { store.listeners.delete(id); };
  },
}));

vi.mock("@/lib/pkm/memory-pages", () => ({
  memoryPages: (markdown: string | null) => markdown ? [{ body: markdown }] : [],
}));

const access = { userId: "a", vaultOwnerToken: "test", vaultKey: "test", enabled: true };
const mount = () => renderHook(useMemoryPages, { initialProps: access });

describe("useMemoryPages", () => {
  beforeEach(() => {
    store.load.mockReset().mockResolvedValue(null);
    store.documents.set("a", "teal");
  });

  afterEach(() => {
    cleanup();
    store.listeners.clear();
    store.documents.clear();
  });

  it("does not replay an older read after a correction was published", async () => {
    let finish!: (value: { markdown: string }) => void;
    store.load.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const { result } = mount();
    act(() => {
      store.documents.set("a", "maroon");
      store.listeners.get("a")!();
    });
    expect(result.current.pages[0]?.body).toBe("maroon");
    await act(async () => { finish({ markdown: "teal" }); });
    expect(result.current.pages[0]?.body).toBe("maroon");
  });

  it("drops a cleared snapshot and can retry without waiting forever", async () => {
    const { result } = mount();
    await act(async () => {});
    expect(result.current.pages[0]?.body).toBe("teal");
    act(() => {
      store.documents.delete("a");
      store.listeners.get("a")!();
    });
    expect(result.current.pages).toEqual([]);
    expect(result.current.failed).toBe(true);
    store.load.mockImplementationOnce(async () => {
      store.documents.set("a", "updated");
      store.listeners.get("a")!();
      return { markdown: "updated" };
    });
    await act(async () => result.current.retry());
    expect(result.current.pages[0]?.body).toBe("updated");
    expect(result.current.failed).toBe(false);
  });

  it("binds every render to the current owner and stops listening when disabled", async () => {
    const { result, rerender } = mount();
    store.load.mockRejectedValueOnce(new Error("unavailable"));
    rerender({ ...access, userId: "b" });
    expect(result.current.pages).toEqual([]);
    expect(store.listeners.has("a")).toBe(false);
    await waitFor(() => expect(result.current.failed).toBe(true));
    rerender({ ...access, enabled: false });
    expect(result.current.pages).toEqual([]);
    expect(result.current.loading).toBe(false);
    expect(result.current.failed).toBe(false);
    expect(store.listeners.size).toBe(0);
  });
});
