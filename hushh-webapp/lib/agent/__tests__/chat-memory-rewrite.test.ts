// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import { rewriteChatMemory } from "../chat-memory-rewrite";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("@/lib/services/api-service", () => ({ ApiService: { ownerPodRequest: request } }));
vi.mock("@/lib/services/private-agent-specialist-chat", () => ({ ownerContentIsPrivate: async () => true }));

const session = { userId: "owner", vaultKey: "fixture", vaultOwnerToken: "fixture" };
const input = {
  currentMarkdown: "", maxTokens: 256, format: "v2" as const,
  messages: [{ id: "m", conversationId: "c", content: "A test fact", role: "user" as const }],
};
const extra = (field: string) => ({ loc: ["body", field], type: "extra_forbidden", input: "private" });
beforeEach(() => { request.mockReset(); });

it("recognizes a legacy rewrite schema without replaying a downgraded request", async () => {
  request.mockResolvedValue(Response.json({ detail: [extra("format"), extra("mode")] }, { status: 422 }));
  await expect(rewriteChatMemory(session, input)).rejects.toThrow("POD_MEMORY_FORMAT_UNSUPPORTED");
  expect(request).toHaveBeenCalledTimes(1);
  expect(JSON.parse(request.mock.calls[0]![1].body)).toMatchObject({ format: "v2", mode: "chat" });
});

it.each([
  { detail: [extra("messages")] },
  { detail: [{ ...extra("format"), type: "string_too_long" }] },
  { detail: [{ ...extra("format"), loc: ["body", "messages", 0, "format"] }] },
  { detail: [extra("format"), extra("unexpected")] },
  { detail: [] },
])("preserves ordinary validation failures %#", async (body) => {
  request.mockResolvedValue(Response.json(body, { status: 422 }));
  await expect(rewriteChatMemory(session, input)).rejects.toThrow("MEMORY_REWRITE_FAILED_422");
});

it("keeps the working path to one request", async () => {
  request.mockResolvedValue(Response.json({ markdown: "Saved" }));
  await expect(rewriteChatMemory(session, input)).resolves.toEqual({ markdown: "Saved" });
  expect(request).toHaveBeenCalledTimes(1);
});

it("accepts a real Python RewritePagedMemoryResponse pending_conflicts wire payload through Replace", async () => {
  const { applyPendingMemoryConflictResolution, emptyMemoryV2 } = await import("@/lib/pkm/memory-v2");
  const carDoc = `${emptyMemoryV2()}\n<!-- PAGE: about | folder: notes | updated: 2026-12-31 -->\n# About\n\n- Drives a Honda Civic\n- Speaks Hindi\n`;
  // Exact snake_case JSON serialized by Python apply_v2_page_deltas + RewritePagedMemoryResponse.model_dump()
  request.mockResolvedValue(
    Response.json({
      markdown: carDoc,
      owner_requests: [
        { page: "about", action: "correct", quote: "I sold my car yesterday", targets: ["Drives a Honda Civic"] },
      ],
      pending_conflicts: [
        {
          id: "about:347e4e699606:8643aaa4",
          page: "about",
          existing: "- Drives a Honda Civic",
          proposed: "- Sold their car",
          base_revision_hash: "s1:347e4e6996062e07",
          base_updated: "2026-12-31",
          question: 'Replace "Drives a Honda Civic" with "Sold their car" on about?',
        },
      ],
    }),
  );
  const wire = await rewriteChatMemory(session, {
    ...input,
    currentMarkdown: carDoc,
    messages: [{ id: "m-car", conversationId: "c", content: "I sold my car yesterday", role: "user" }],
  });
  expect(wire.pendingConflicts).toHaveLength(1);
  const resolved = applyPendingMemoryConflictResolution({
    currentMarkdown: carDoc,
    conflict: wire.pendingConflicts![0]!,
    decision: "replace",
    now: new Date("2026-12-31T00:00:00Z"),
  });
  expect(resolved.ok).toBe(true);
  if (resolved.ok) {
    expect(resolved.markdown).toContain("- Sold their car");
    expect(resolved.markdown).not.toContain("Drives a Honda Civic");
  }
});
