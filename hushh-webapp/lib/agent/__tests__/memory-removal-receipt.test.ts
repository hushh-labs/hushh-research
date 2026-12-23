// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ load: vi.fn(), replace: vi.fn(), peek: vi.fn(), pod: vi.fn(),
  toast: Object.assign(vi.fn(), { success: vi.fn(), warning: vi.fn(), error: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@/lib/pkm/markdown-memory", () => ({ loadMarkdownMemory: mocks.load,
  replaceChatMarkdownMemory: mocks.replace, peekMarkdownMemory: mocks.peek }));
vi.mock("@/lib/services/api-service", () => ({ ApiService: { ownerPodRequest: mocks.pod } }));
vi.mock("@/lib/auth/firebase-session-owner", () => ({ isFirebaseSessionOwnerCurrent: () => true }));
vi.mock("@/lib/services/secure-durable-resource-service", () => ({
  SecureDurableResourceService: { read: async () => null, write: async () => ({ generation: 0, revision: 1 }),
    version: async () => ({ generation: 0, revision: 0 }) },
  subscribeDurableOwnerReset: () => () => undefined,
}));

import { createChatMemoryRuntime } from "../chat-memory-runtime";
import { reportMemoryRemoval } from "../memory-removal-receipt";
import { emptyMemoryV2 } from "@/lib/pkm/memory-v2";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const FACT = "- Favourite flower is marigold";
let markdown: string;
let checkpoint: unknown;
let runtime: ReturnType<typeof createChatMemoryRuntime> | null = null;
const pages = (...facts: string[]) => emptyMemoryV2().replace("## Facts", `## Facts\n\n${facts.join("\n")}`);
const heard = () => [mocks.toast, mocks.toast.success, mocks.toast.warning, mocks.toast.error]
  .flatMap((toast) => toast.mock.calls.map(([text]) => text as string));

/** One owner message, through the real chat memory run, the real report and the real sandbox copy. */
async function say(content: string, rewrite: (current: string) => string | Promise<string>) {
  runtime = createChatMemoryRuntime({
    getSession: () => ({ userId: "owner", vaultKey: "key", vaultOwnerToken: "token" }),
    memoryFormat: async () => "v2",
    onV2Removal: (result) => reportMemoryRemoval("owner", result),
    rewrite: async ({ currentMarkdown }) => ({ markdown: await rewrite(currentMarkdown),
      ownerRequests: [{ page: "memory", action: "remove", quote: content }] }),
  });
  await runtime.registerSnapshot({ conversationId: "chat",
    messages: [{ id: content, conversationId: "chat", role: "user", content }] });
  await runtime.trigger("remember").catch(() => undefined);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  publishValidatedAuthSessionPrincipal({ firebaseUid: "owner", ownerId: "owner", accountGeneration: 1 });
  markdown = pages(FACT, "- Lives in Pune");
  checkpoint = { version: 1, editGeneration: 0, conversations: {}, requests: [] };
  mocks.load.mockImplementation(async () => ({ markdown, persisted: true, chatMemoryCheckpoint: structuredClone(checkpoint) }));
  mocks.peek.mockImplementation(() => ({ markdown, updatedAt: "2026-12-22T10:00:00.000Z" }));
  mocks.replace.mockImplementation(async (params) => {
    markdown = params.markdown; checkpoint = params.checkpoint;
    return { success: true };
  });
  mocks.pod.mockImplementation(async () => new Response('{"stored":true}'));
});
afterEach(() => { runtime?.clear(); runtime = null; advanceVaultSessionEpoch(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe("what the app says after One is asked to forget something", () => {
  const forget = (current: string) => current.replace(`${FACT}\n`, "");

  it("confirms only after the private agent stored the memory without the fact", async () => {
    let answer!: (response: Response) => void;
    mocks.pod.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    await say("Forget my favourite flower", forget);
    await vi.waitFor(() => expect(mocks.pod).toHaveBeenCalledOnce());
    expect(JSON.parse(mocks.pod.mock.calls[0]![1].body).markdown).not.toContain("marigold");
    expect(heard()).toEqual([]);
    answer(new Response('{"stored":true}'));
    await vi.waitFor(() => expect(heard()).toEqual(["Removed from your memory."]));
  });

  it.each([
    ["refuses", async () => new Response("{}", { status: 404 })],
    ["kept a newer copy", async () => new Response('{"stored":false}')],
    ["gives an unreadable answer", async () => new Response("<html>")],
  ])("does not confirm when the private agent %s", async (_case, reply) => {
    mocks.pod.mockImplementation(reply);
    await say("Forget my favourite flower", forget);
    await vi.waitFor(() => expect(mocks.toast.warning).toHaveBeenCalledOnce());
    expect(mocks.pod).toHaveBeenCalled();
    expect(heard()[0]).toContain("not confirmed yet");
    expect(mocks.toast.success).not.toHaveBeenCalled();
  });

  it("says so once when the removal could not be saved", async () => {
    await say("Forget my favourite flower", () => { throw new Error("offline"); });
    await vi.waitFor(() => expect(mocks.toast.error).toHaveBeenCalledOnce());
    await runtime!.trigger("remember").catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve));
    expect(heard()).toEqual(["One couldn't remove that yet. You can remove it yourself in Memory."]);
    expect(mocks.pod).not.toHaveBeenCalled();
    // A second request that fails is news, even while the first still waits.
    await runtime!.registerSnapshot({ conversationId: "chat",
      messages: [{ id: "later", conversationId: "chat", role: "user", content: "Drop my address from what you know" }] });
    await runtime!.trigger("remember").catch(() => undefined);
    await vi.waitFor(() => expect(mocks.toast.error).toHaveBeenCalledTimes(2));
  });

  it("says nothing was removed when the memory still holds every fact", async () => {
    await say("Forget my shoe size", (current) => current);
    await vi.waitFor(() => expect(heard()).toHaveLength(1));
    expect(heard()[0]).toContain("No saved fact was removed.");
  });

  it("does not tell someone who may mean a draft that no fact was removed", async () => {
    await say("Delete that", (current) => current);
    await vi.waitFor(() => expect(mocks.replace).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(heard()).toEqual([]);
  });

  it.each(["Don't forget I live in Pune", "Delete that draft", "My favourite flower is a rose"])(
    "stays quiet for %j", async (content) => {
      // Even when the same run tidied a fact away: the owner did not ask for that.
      await say(content, forget);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(mocks.replace).toHaveBeenCalled();
      expect(heard()).toEqual([]);
    });
});
