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
