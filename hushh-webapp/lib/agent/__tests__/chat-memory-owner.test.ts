import { afterEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { advanceVaultSessionEpoch, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { ownerChatMemory } from "../chat-memory-owner";
import { createChatMemoryRuntime } from "../chat-memory-runtime";

vi.mock("../chat-memory-runtime", () => ({
  createChatMemoryRuntime: vi.fn(() => ({ clear: vi.fn() })),
}));
vi.mock("../chat-memory-rewrite", () => ({ rewriteChatMemory: vi.fn() }));
vi.mock("@/lib/pkm/memory-format", () => ({ resolveMemoryFormat: async () => "v2" }));
vi.mock("@/lib/services/private-agent-specialist-chat", () => ({ ownerContentIsPrivate: async () => false }));
vi.mock("@/lib/services/secure-durable-resource-service", () => ({ subscribeDurableOwnerReset: () => vi.fn() }));
vi.mock("@/lib/pkm/wiki-projection-queue", () => ({
  createWikiProjectionQueue: () => ({ saved: vi.fn(), backfill: vi.fn(), dispose: vi.fn() }),
}));
vi.mock("@/lib/pkm/markdown-memory", () => ({
  peekMarkdownMemory: () => ({
    persisted: true, markdown: "updated", syncStatus: "synced", updatedAt: "2026-12-01", dataVersion: 1,
  }),
}));
vi.mock("@/lib/pkm/agent-core-markdown-files", () => ({
  syncStyleFromMemoryV2: vi.fn(), clearCoreAgentMarkdownCache: vi.fn(),
}));
vi.mock("../agent-pkm-memory", () => ({ clearAgentPkmContext: vi.fn() }));
vi.mock("@/lib/services/pod-memory-document-sync", () => ({ confirmedMemoryCopy: async () => false }));

afterEach(() => {
  advanceVaultSessionEpoch();
  publishValidatedAuthSessionOwner(null);
  toast.dismiss("memory-saved");
});

it("replaces a saved receipt with mirror lag and dropped writes without retaining its controls", async () => {
  publishValidatedAuthSessionOwner("owner");
  ownerChatMemory({
    userId: "owner", vaultEpoch: snapshotVaultSessionEpoch(), vaultKey: "key",
    token: "token", readToken: () => "token",
  });
  const [callbacks] = vi.mocked(createChatMemoryRuntime).mock.calls[0]!;
  const receipt = { id: "memory-saved", position: "bottom-center" } as const;
  toast("Saved to Wiki", {
    ...receipt,
    action: { label: "Undo", onClick: vi.fn() },
    cancel: { label: "View change", onClick: vi.fn() },
  });

  await callbacks.onV2Saved!({
    previousMarkdown: "previous", markdown: "updated", changedPages: ["memory"], quietly: true,
  });
  await vi.waitFor(() => expect(toast.getToasts()).toMatchObject([{
    ...receipt, title: "Memory updated in your vault. One hasn't confirmed sync yet.",
    action: undefined, cancel: undefined,
  }]));

  callbacks.onV2Dropped!("too_large");
  await vi.waitFor(() => expect(toast.getToasts()).toMatchObject([{
    ...receipt, type: "error", title: expect.stringContaining("Your memory is full"),
    action: undefined, cancel: undefined,
  }]));
});
