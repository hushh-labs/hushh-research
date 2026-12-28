// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ load: vi.fn(), replace: vi.fn(), sync: vi.fn(async () => undefined),
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@/lib/pkm/markdown-memory", () => ({ loadMarkdownMemory: mocks.load, replaceMarkdownMemoryDocument: mocks.replace }));
vi.mock("@/lib/pkm/agent-core-markdown-files", () => ({ clearCoreAgentMarkdownCache: vi.fn(), syncStyleFromMemoryV2: mocks.sync }));
vi.mock("@/lib/agent/agent-pkm-memory", () => ({ clearAgentPkmContext: vi.fn() }));

import {
  askToSaveMemory,
  memoryChangeSummary,
  memoryToastTitle,
  memoryUndoneToastTitle,
  showMemorySaved,
} from "../memory-save-receipt";
import { INTERNAL_APP_NAVIGATION_REQUEST_EVENT } from "@/lib/utils/browser-navigation";
import { emptyMemoryV2 } from "@/lib/pkm/memory-v2";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const before = emptyMemoryV2().replace("## Facts", "## Facts\n\n- Lives in Pune");
const after = before.replace("- Lives in Pune", "- Lives in Austin\n- Plays chess");
const session = { userId: "owner", vaultKey: "key", vaultOwnerToken: "token" };
const saved = () => showMemorySaved({ getSession: () => session, previousMarkdown: before, markdown: after });
const shown = async () => {
  await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalled());
  return mocks.toast.mock.calls[0] as unknown as [string, { position: string; description?: string; action: { onClick: () => void }; cancel: { label: string; onClick: () => void } }];
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.load.mockResolvedValue({ markdown: after, persisted: true });
  mocks.replace.mockResolvedValue({ success: true });
});

describe("a saved memory", () => {
  it("keeps private facts out of the saved notification and undoes in one tap", async () => {
    saved();
    const [title, options] = await shown();
    expect(title).toBe("Saved to Wiki");
    expect(options).toMatchObject({ id: "memory-saved", position: "bottom-center" });
    expect(options.description).toBeUndefined();
    options.action.onClick();
    await vi.waitFor(() => expect(mocks.toast.success).toHaveBeenCalledWith(expect.any(String), { id: "memory-saved", position: "bottom-center" }));
    expect(mocks.replace).toHaveBeenCalledWith(expect.objectContaining({ markdown: before, expectedMarkdown: after, revisionReason: "undo" }));
  });

  it("reveals a correction only on request in the same unlocked session", async () => {
    showMemorySaved({ getSession: () => session, previousMarkdown: before, markdown: before.replace("Pune", "Austin") });
    const [title, options] = await shown();
    expect(title).toBe("Saved to Wiki");
    expect(options.cancel.label).toBe("View change");
    options.cancel.onClick();
    expect(mocks.toast.mock.calls.at(-1)?.[0]).toBe("Lives in Pune → Lives in Austin");
    advanceVaultSessionEpoch();
    options.cancel.onClick();
    expect(mocks.toast).toHaveBeenCalledTimes(2);
  });

  it("compares and swaps the latest version and syncs only the reversed change", async () => {
    const corrected = before.replace("Pune", "Austin");
    const latest = corrected.replace("Austin", "Austin\n- Plays chess");
    mocks.load.mockResolvedValue({ markdown: latest, persisted: true });
    showMemorySaved({ getSession: () => session, previousMarkdown: before, markdown: corrected });
    (await shown())[1].action.onClick();
    await vi.waitFor(() => expect(mocks.sync).toHaveBeenCalledOnce());
    expect(mocks.load).toHaveBeenCalledWith(expect.objectContaining({ forceRefresh: true }));
    const write = mocks.replace.mock.calls[0]![0];
    expect(write).toMatchObject({ expectedMarkdown: latest, expectedPersisted: true, revisionReason: "undo" });
    expect(write.markdown).toContain("- Lives in Pune\n- Plays chess");
    expect(mocks.sync).toHaveBeenCalledWith(expect.objectContaining({ previousMarkdown: latest, markdown: write.markdown }));
  });

  it("refuses an owner change during the fresh read", async () => {
    let live = session;
    mocks.load.mockImplementationOnce(async () => {
      live = { ...session, userId: "other" };
      return { markdown: after, persisted: true };
    });
    showMemorySaved({ getSession: () => live, previousMarkdown: before, markdown: after });
    (await shown())[1].action.onClick();
    await vi.waitFor(() => expect(mocks.toast.error).toHaveBeenCalled());
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it("does not undo over a later change, and says where to go", async () => {
    mocks.replace.mockResolvedValue({ success: false, conflict: true });
    saved();
    (await shown())[1].action.onClick();
    await vi.waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith(expect.stringContaining("History"), { id: "memory-saved", position: "bottom-center" }));
  });

  it("writes nothing once the vault has locked", async () => {
    saved();
    const [, options] = await shown();
    advanceVaultSessionEpoch();
    options.action.onClick();
    await vi.waitFor(() => expect(mocks.toast.error).toHaveBeenCalled());
    expect(mocks.replace).not.toHaveBeenCalled();
  });
});

it("asks in a single title block with the changed facts and passes the answer on", async () => {
  const answer = vi.fn();
  const dismiss = askToSaveMemory({ previousMarkdown: before, markdown: after, answer });
  const [title, options] = await shown();
  expect(title).toBe("Save to memory? Lives in Austin; Plays chess; Removes: Lives in Pune");
  expect(options.description).toBeUndefined();
  expect(options.position).toBe("bottom-center");
  options.cancel.onClick();
  expect(answer).toHaveBeenCalledWith(false);
  dismiss();
  await vi.waitFor(() => expect(mocks.toast.dismiss).toHaveBeenCalled());
});

it("keeps many facts or a long fact inside the two-line toast title ceiling", async () => {
  const many = Array.from({ length: 9 }, (_, index) => `- Fact ${index}`).join("\n");
  askToSaveMemory({ previousMarkdown: before, markdown: before.replace("- Lives in Pune", `- Lives in Pune\n${many}`), answer: vi.fn() });
  const [title, options] = await shown();
  expect(title).toBe("Save to memory? Fact 0; Fact 1; Fact 2; Fact 3; Fact 4; Fact 5 (+3 more)");
  expect(title.length).toBeLessThanOrEqual(72);
  expect(options.description).toBeUndefined();

  const longFact = "- Works best in the morning and keeps Friday afternoons completely free for quiet reading";
  const clipped = memoryToastTitle("saved", before, before.replace("- Lives in Pune", `- Lives in Pune\n${longFact}`));
  expect(clipped.length).toBeLessThanOrEqual(72);
  expect(clipped).toBe("Saved to Wiki");
  expect(memoryToastTitle("saved", before, before)).toBe("Saved to Wiki");
});

it("keeps a long change short", () => {
  const many = Array.from({ length: 9 }, (_, index) => `- Fact ${index}`).join("\n");
  expect(memoryChangeSummary(before, before.replace("- Lives in Pune", `- Lives in Pune\n${many}`))).toBe("Fact 0\nFact 1\nFact 2\nand 6 more");
});

it("shows a single correction in order only during opt-in review", () => {
  const corrected = before.replace("Pune", "Austin");
  expect(memoryChangeSummary(before, corrected)).toBe("Lives in Pune → Lives in Austin");
  expect(memoryToastTitle("ask", before, corrected)).toBe("Save to memory? Lives in Pune → Lives in Austin");
  expect(memoryToastTitle("saved", before, corrected)).toBe("Saved to Wiki");
  const long = before.replace("Pune", "Pune near the park at the end of the long road beside the old school");
  const title = memoryToastTitle("ask", long, corrected);
  expect(title).toContain(" → Lives in Austin");
  expect(title.length).toBeLessThanOrEqual(72);
});

it("confirms the specific reverted item on explicit Undo and routes View Wiki to Personal Wiki", async () => {
  const corrected = before.replace("Pune", "Austin");
  expect(memoryUndoneToastTitle(before, corrected)).toBe("Undone: back to Lives in Pune.");
  const added = before.replace("- Lives in Pune", "- Lives in Pune\n- Prefers window seat");
  expect(memoryUndoneToastTitle(before, added)).toBe("Undone: removed Prefers window seat.");
  expect(memoryUndoneToastTitle(added, before)).toBe("Undone: restored Prefers window seat.");
  expect(memoryUndoneToastTitle(before, after)).toBe("Memory change undone.");

  mocks.load.mockResolvedValue({ markdown: corrected, persisted: true });
  showMemorySaved({ getSession: () => session, previousMarkdown: before, markdown: corrected });
  const [, correctionOptions] = await shown();
  correctionOptions.action.onClick();
  await vi.waitFor(() =>
    expect(mocks.toast.success).toHaveBeenCalledWith(
      "Undone: back to Lives in Pune.",
      { id: "memory-saved", position: "bottom-center" },
    ),
  );

  vi.clearAllMocks();
  const navEvents: string[] = [];
  const onNav = (event: Event) => {
    navEvents.push((event as CustomEvent<{ href: string }>).detail.href);
  };
  window.addEventListener(INTERNAL_APP_NAVIGATION_REQUEST_EVENT, onNav);
  try {
    saved();
    const [, multiOptions] = await shown();
    expect(multiOptions.cancel.label).toBe("View Wiki");
    multiOptions.cancel.onClick();
    expect(navEvents).toEqual(["/one/files?folder=personal-wiki"]);
  } finally {
    window.removeEventListener(INTERNAL_APP_NAVIGATION_REQUEST_EVENT, onNav);
  }
});
