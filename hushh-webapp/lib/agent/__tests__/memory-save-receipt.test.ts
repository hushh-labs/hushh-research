// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ replace: vi.fn(), sync: vi.fn(async () => undefined),
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@/lib/pkm/markdown-memory", () => ({ replaceMarkdownMemoryDocument: mocks.replace }));
vi.mock("@/lib/pkm/agent-core-markdown-files", () => ({ clearCoreAgentMarkdownCache: vi.fn(), syncStyleFromMemoryV2: mocks.sync }));
vi.mock("@/lib/agent/agent-pkm-memory", () => ({ clearAgentPkmContext: vi.fn() }));

import { askToSaveMemory, memoryChangeSummary, showMemorySaved } from "../memory-save-receipt";
import { emptyMemoryV2 } from "@/lib/pkm/memory-v2";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const before = emptyMemoryV2().replace("## Facts", "## Facts\n\n- Lives in Pune");
const after = before.replace("- Lives in Pune", "- Lives in Austin\n- Plays chess");
const session = { userId: "owner", vaultKey: "key", vaultOwnerToken: "token" };
const saved = () => showMemorySaved({ getSession: () => session, previousMarkdown: before, markdown: after });
const shown = async () => {
  await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalled());
  return mocks.toast.mock.calls[0] as unknown as [string, { description: string; action: { onClick: () => void }; cancel: { onClick: () => void } }];
};

beforeEach(() => { vi.clearAllMocks(); mocks.replace.mockResolvedValue({ success: true }); });

describe("a saved memory", () => {
  it("says what changed and undoes it in one tap", async () => {
    saved();
    const [title, options] = await shown();
    expect(title).toBe("Saved to memory");
    expect(options.description).toBe("Lives in Austin\nPlays chess\nRemoves: Lives in Pune");
    options.action.onClick();
    await vi.waitFor(() => expect(mocks.toast.success).toHaveBeenCalled());
    expect(mocks.replace).toHaveBeenCalledWith(expect.objectContaining({ markdown: before, expectedMarkdown: after, revisionReason: "undo" }));
  });

  it("does not undo over a later change, and says where to go", async () => {
    mocks.replace.mockResolvedValue({ success: false, conflict: true });
    saved();
    (await shown())[1].action.onClick();
    await vi.waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith(expect.stringContaining("History"), expect.anything()));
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

it("asks with the exact facts and passes the answer on", async () => {
  const answer = vi.fn();
  const dismiss = askToSaveMemory({ previousMarkdown: before, markdown: after, answer });
  const [title, options] = await shown();
  expect(title).toBe("Save this to memory?");
  expect(options.description).toContain("Plays chess");
  options.cancel.onClick();
  expect(answer).toHaveBeenCalledWith(false);
  dismiss();
  await vi.waitFor(() => expect(mocks.toast.dismiss).toHaveBeenCalled());
});

it("asks about every fact, however many there are", async () => {
  const many = Array.from({ length: 9 }, (_, index) => `- Fact ${index}`).join("\n");
  askToSaveMemory({ previousMarkdown: before, markdown: before.replace("- Lives in Pune", `- Lives in Pune\n${many}`), answer: vi.fn() });
  const [, options] = await shown();
  expect(options.description.split("\n")).toHaveLength(9);
});

it("keeps a long change short", () => {
  const many = Array.from({ length: 9 }, (_, index) => `- Fact ${index}`).join("\n");
  expect(memoryChangeSummary(before, before.replace("- Lives in Pune", `- Lives in Pune\n${many}`))).toBe("Fact 0\nFact 1\nFact 2\nand 6 more");
});
