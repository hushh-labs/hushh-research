// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ load: vi.fn(), replace: vi.fn(), read: vi.fn(), write: vi.fn(), version: vi.fn(), rewrite: vi.fn(), check: vi.fn() }));
vi.mock("@/lib/pkm/markdown-memory", () => ({ loadMarkdownMemory: mocks.load, replaceChatMarkdownMemory: mocks.replace,
  subscribeMarkdownMemory: () => () => undefined, peekMarkdownMemory: () => null }));
vi.mock("@/lib/services/secure-durable-resource-service", () => ({
  SecureDurableResourceService: { read: mocks.read, write: mocks.write, version: mocks.version },
  subscribeDurableOwnerReset: () => () => undefined,
}));
vi.mock("@/lib/agent/agent-pkm-auto-save-policy", () => ({ AGENT_PKM_PRODUCT_DEFAULT_EFFECTIVE_AT: "2026-09-04T00:00:00.000Z" }));
vi.mock("@/lib/pkm/memory-format", () => ({ resolveMemoryFormat: async () => "v1", resolveMemoryFormatForSaving: async () => "v1" }));
vi.mock("@/lib/agent/chat-memory-rewrite", () => ({ rewriteChatMemory: mocks.rewrite }));
vi.mock("@/lib/agent/memory-autowriter-telemetry", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/agent/memory-autowriter-telemetry")>(), recordMemoryCheck: mocks.check }));
import { awaitOwnerChatMemorySettled, ownerChatMemory } from "../chat-memory-owner";
import {
  createChatMemoryRuntime,
  COMPLETED_CHAT_MEMORY_IDLE_MS,
  DEFAULT_CHAT_MEMORY_IDLE_MS,
  hasImmediateMemoryMutationCue,
  type ChatMemoryMessage,
  type ChatMemoryRewrite,
  type ChatMemoryRewriteInput,
} from "../chat-memory-runtime";
import { forgetRequest } from "@/lib/pkm/forget-request";
import { addsInvalidMemoryDate } from "@/lib/pkm/memory-date";
import { emptyMemoryV2, spliceMemoryV2Page } from "@/lib/pkm/memory-v2";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { advanceVaultSessionEpoch, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { DurableResourceError } from "@/lib/services/durable-resource-error";

let memory: { markdown: string; persisted: boolean; chatMemoryCheckpoint: { version: 1; editGeneration: number; conversations: Record<string, string[]>; requests: string[] } };
let durable: unknown;
let revision: number;
const session = { userId: "owner", vaultKey: "key", vaultOwnerToken: "token" };
const source = (id: string, content = `Owner detail ${id}`): ChatMemoryMessage => ({ id, conversationId: "chat", role: "user", content });
const runtimes: ReturnType<typeof createChatMemoryRuntime>[] = [];
type Rewrite = ReturnType<typeof vi.fn<(input: ChatMemoryRewriteInput) => Promise<ChatMemoryRewrite>>>;
function create(rewrite: Rewrite = vi.fn(async (_input: ChatMemoryRewriteInput) => ({ markdown: "- Updated memory\n" })), options = {}) {
  const runtime = createChatMemoryRuntime({ getSession: () => session, rewrite, ...options });
  runtimes.push(runtime); return { runtime, rewrite };
}
beforeEach(() => {
  vi.clearAllMocks(); publishValidatedAuthSessionOwner("owner");
  memory = { markdown: "- Existing fact\n", persisted: true,
    chatMemoryCheckpoint: { version: 1, editGeneration: 0, conversations: {}, requests: [] } };
  durable = null; revision = 0;
  mocks.load.mockImplementation(async () => structuredClone(memory));
  mocks.replace.mockImplementation(async params => {
    await params.beforeEffect();
    if (params.expectedMarkdown !== memory.markdown ||
      JSON.stringify(params.expectedCheckpoint) !== JSON.stringify(memory.chatMemoryCheckpoint)) return { success: false, conflict: true };
    memory = { ...memory, markdown: params.markdown, chatMemoryCheckpoint: structuredClone(params.checkpoint) };
    return { success: true };
  });
  mocks.version.mockImplementation(async () => ({ generation: 0, revision }));
  mocks.read.mockImplementation(async () => durable ? { value: structuredClone(durable), generation: 0, revision } : null);
  mocks.write.mockImplementation(async params => {
    if (!params.isCurrent()) throw new Error("Retired session");
    durable = structuredClone(params.value); revision += 1; return { generation: 0, revision };
  });
});
afterEach(() => { advanceVaultSessionEpoch(); runtimes.splice(0).forEach(runtime => runtime.clear()); vi.useRealTimers(); });

describe("incremental owner chat memory", () => {
  it("pays for one rewrite per request, not one for every later message", async () => {
    const { runtime, rewrite } = create();
    const asked = source("a", "Forget my address");
    await runtime.registerSnapshot({ conversationId: "chat", messages: [asked] });
    await vi.waitFor(() => expect(memory.chatMemoryCheckpoint.conversations.chat).toContain("a"));
    const reply: ChatMemoryMessage = { ...source("b", "I'm removing your address from memory."), role: "assistant" };
    await runtime.registerSnapshot({ conversationId: "chat", messages: [asked, reply] });
    await runtime.registerSnapshot({ conversationId: "chat", messages: [asked, reply, source("c", "Tell me a joke")] });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(rewrite).toHaveBeenCalledTimes(1);
    await runtime.registerSnapshot({ conversationId: "chat", messages: [asked, reply, source("c", "Tell me a joke"), source("d", "Forget my old job")] });
    await vi.waitFor(() => expect(rewrite).toHaveBeenCalledTimes(2));
  });
  it("pays once when the screen asks twice and One replies during the rewrite", async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const { runtime, rewrite } = create(vi.fn(async () => { await held; return { markdown: "# Memory" }; }));
    const asked = source("a", "Forget my address");
    await runtime.registerSnapshot({ conversationId: "chat", messages: [asked] });
    await vi.waitFor(() => expect(rewrite).toHaveBeenCalledOnce());
    const again = runtime.trigger("remember");
    const reply: ChatMemoryMessage = { ...source("b", "I'm removing your address from memory."), role: "assistant" };
    await runtime.registerSnapshot({ conversationId: "chat", messages: [asked, reply] });
    // The owner's next message waits for this save, and must not add one of its own.
    const settled = runtime.awaitSettled();
    release();
    await Promise.all([again, settled]);
    expect(rewrite).toHaveBeenCalledOnce();
    // The reply never pays on its own: it goes with the owner's next words.
    await runtime.registerSnapshot({ conversationId: "chat", messages: [asked, reply, source("c", "My sister is called Ana")] });
    await runtime.trigger("switch");
    expect(rewrite.mock.calls.at(-1)![0].messages.map((message: ChatMemoryMessage) => message.id)).toEqual(["b", "c"]);
  });
  it("keeps one owner writer across navigation and cancels it immediately on lock", async () => {
    const owner = { ...session, token: session.vaultOwnerToken, vaultEpoch: snapshotVaultSessionEpoch(), readToken: () => session.vaultOwnerToken };
    const first = ownerChatMemory(owner);
    const afterNavigation = ownerChatMemory(owner);
    expect(afterNavigation).toBe(first);
    await first.registerSnapshot({ conversationId: "chat", messages: [source("nav")] });
    let release!: (value: { markdown: string }) => void;
    mocks.rewrite.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const rewrite = afterNavigation.trigger("switch");
    await vi.waitFor(() => expect(mocks.rewrite).toHaveBeenCalledOnce());
    advanceVaultSessionEpoch();
    release({ markdown: "- Late result after lock" });
    await expect(rewrite).rejects.toThrow();
    expect(mocks.replace).not.toHaveBeenCalled();
    expect(memory.markdown).toContain("Existing fact");
  });

  it("commits only new messages and checkpoints tokens only after the store acknowledges", async () => {
    const { runtime, rewrite } = create();
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("a")] });
    await runtime.recordUsage({ requestId: "r1", inputTokens: 20 });
    mocks.replace.mockResolvedValueOnce({ success: false });
    expect(await runtime.trigger("remember")).toBe(false);
    expect(memory.chatMemoryCheckpoint.requests).toEqual([]);
    expect(await runtime.trigger("remember")).toBe(true);
    expect(memory.chatMemoryCheckpoint.conversations.chat).toEqual(["a"]);
    expect(memory.chatMemoryCheckpoint.requests).toEqual(["r1"]);
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("a"), source("b")] });
    await runtime.trigger("new_chat");
    expect(rewrite.mock.calls.at(-1)![0].messages.map((message: ChatMemoryMessage) => message.id)).toEqual(["b"]);
  });

  it("retains arrivals during a rewrite and subtracts only its acknowledged request window", async () => {
    let release!: (value: { markdown: string }) => void;
    const rewrite = vi.fn(() => new Promise<{ markdown: string }>(resolve => { release = resolve; }));
    const { runtime } = create(rewrite);
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("a")] });
    await runtime.recordUsage({ requestId: "r1", inputTokens: 30 });
    const operation = runtime.trigger("remember");
    await vi.waitFor(() => expect(rewrite).toHaveBeenCalledOnce());
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("a"), source("b")] });
    await runtime.recordUsage({ requestId: "r2", inputTokens: 40 });
    release({ markdown: "- A was integrated\n" }); await operation;
    expect(memory.chatMemoryCheckpoint.requests).toEqual(["r1"]);
    expect(durable).toMatchObject({ messages: [{ id: "b" }], requests: [{ requestId: "r2", inputTokens: 40 }] });
  });

  it("reprepares against a concurrent document and withdraws pre-edit sources after Forget", async () => {
    const rewrite = vi.fn(async () => {
      memory = { ...memory, markdown: "- Owner edited\n", chatMemoryCheckpoint: { ...memory.chatMemoryCheckpoint, editGeneration: 1 } };
      return { markdown: "- Stale result\n" };
    });
    const { runtime } = create(rewrite);
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("a")] });
    await runtime.recordUsage({ requestId: "r1", inputTokens: 75 });
    expect(await runtime.trigger("remember")).toBe(false);
    expect(memory.markdown).toBe("- Owner edited\n");
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("a"), source("b")] });
    expect(durable).toMatchObject({ messages: [{ id: "b" }] });
    expect(durable).toMatchObject({ requests: [{ requestId: "r1", inputTokens: 75 }] });
    expect(rewrite).toHaveBeenCalledOnce();
  });

  it("never reads a message deleted while waiting or mid-rewrite, and accepts the same words typed again", async () => {
    const { runtime, rewrite } = create();
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("a"), source("b")] });
    await runtime.withdrawSources("chat", ["a"]);
    expect(durable).toMatchObject({ messages: [{ id: "b" }] });

    let release!: (value: { markdown: string }) => void;
    rewrite.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const running = runtime.trigger("switch");
    await vi.waitFor(() => expect(rewrite).toHaveBeenCalledOnce());
    await runtime.withdrawSources("chat", ["b"]);
    release({ markdown: "- Late result with b\n" });
    expect(await running).toBe(false);
    expect(mocks.replace).not.toHaveBeenCalled();

    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("a")] });
    await runtime.trigger("remember");
    expect(memory.chatMemoryCheckpoint.conversations.chat).toEqual(["a"]);
  });

  it.each(["message", "conversation"])("cancels a prepared save when its %s is withdrawn before persistence", async kind => {
    const onConsolidated = vi.fn();
    const { runtime, rewrite } = create(undefined, { onConsolidated });
    let release!: () => void;
    const paused = new Promise<void>(resolve => { release = resolve; });
    const replace = mocks.replace.getMockImplementation()!;
    mocks.replace.mockImplementationOnce(async params => {
      await params.beforeEffect();
      await paused;
      // The coordinator can translate an aborted effect into a failed result.
      if (kind === "conversation") return replace(params).catch(() => ({ success: false }));
      return replace(params);
    });
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("a")], turnComplete: true });
    const running = runtime.trigger("idle");
    await vi.waitFor(() => expect(mocks.replace).toHaveBeenCalledOnce());
    if (kind === "message") await runtime.withdrawSources("chat", ["a"]);
    else await runtime.withdrawConversation("chat");
    release();
    expect(await running).toBe(false);
    expect(memory.markdown).toBe("- Existing fact\n");
    expect(memory.chatMemoryCheckpoint.conversations).toEqual({});
    expect(onConsolidated).not.toHaveBeenCalled();
    expect(rewrite).toHaveBeenCalledOnce();
    expect(durable).toMatchObject({ messages: [] });
  });

  it("does not persist grant-derived messages or credentials, and refuses late effects after lock", async () => {
    let release!: (value: { markdown: string }) => void;
    const { runtime, rewrite } = create(vi.fn(() => new Promise<{ markdown: string }>(resolve => { release = resolve; })));
    await runtime.registerSnapshot({ conversationId: "chat", messages: [
      source("a", "I like tea. password: not-a-real-password"), { ...source("shared", "Somebody else's private fact"), consentDerived: true },
    ] });
    expect(JSON.stringify(durable)).not.toContain("not-a-real-password");
    expect(JSON.stringify(durable)).not.toContain("Somebody else's private fact");
    const operation = runtime.trigger("remember");
    await vi.waitFor(() => expect(rewrite).toHaveBeenCalledOnce());
    advanceVaultSessionEpoch(); runtime.clear(); release({ markdown: "- Too late\n" });
    await expect(operation).rejects.toMatchObject({ name: "AbortError" });
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it("restores encrypted pending work after refresh and UPSERTs duplicate usage events", async () => {
    const first = create().runtime;
    await first.registerSnapshot({ conversationId: "chat", messages: [source("a")] });
    await first.recordUsage({ requestId: "r1", inputTokens: 30 });
    await first.recordUsage({ requestId: "r1", inputTokens: 50 });
    expect(durable).toMatchObject({ requests: [{ requestId: "r1", inputTokens: 50 }] });
    first.clear();
    const { runtime, rewrite } = create();
    expect(await runtime.trigger("switch")).toBe(true);
    expect(rewrite.mock.calls[0]![0].messages).toHaveLength(1);
    await runtime.recordUsage({ requestId: "r1", inputTokens: 80 });
    expect(durable).toMatchObject({ requests: [] });
  });

  it("drains bounded source prefixes without losing later messages", async () => {
    const { runtime, rewrite } = create();
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("a", "A".repeat(120_000)), source("b", "B".repeat(120_000))] });
    expect(await runtime.trigger("remember")).toBe(true);
    expect(rewrite).toHaveBeenCalledTimes(2);
    expect(rewrite.mock.calls.map(call => call[0].messages.map((message: ChatMemoryMessage) => message.id))).toEqual([["a"], ["b"]]);
    expect(memory.chatMemoryCheckpoint.conversations.chat).toEqual(["a", "b"]);
  });

  it("processes an oversized single prompt as exact ordered parts and never replays committed parts", async () => {
    const content = `${"a".repeat(191_999)}🦊${"b".repeat(20_000)}`;
    const { runtime, rewrite } = create();
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("large", content)] });
    expect(await runtime.trigger("remember")).toBe(true);
    const parts = rewrite.mock.calls.flatMap(call => call[0].messages);
    expect(parts.map(part => part.content).join("")).toBe(content);
    expect(parts.map(part => part.id)).toEqual(["large:part:1/2", "large:part:2/2"]);
    expect(parts.every(part => part.content.length <= 192_000 && part.role === "user" && part.conversationId === "chat")).toBe(true);
    expect(parts[1]!.content.startsWith("🦊")).toBe(true);
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("large", content)] });
    expect(await runtime.trigger("new_chat")).toBe(false);
    expect(rewrite).toHaveBeenCalledTimes(2);
  });

  it("flushes on the idle timer and coalesces simultaneous triggers", async () => {
    vi.useFakeTimers();
    const { runtime, rewrite } = create();
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("a")] });
    await vi.advanceTimersByTimeAsync(150_000);
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("a")] });
    await vi.advanceTimersByTimeAsync(150_000);
    expect(rewrite).toHaveBeenCalledOnce();
    await runtime.trigger("switch");
    expect(rewrite).toHaveBeenCalledOnce();
  });

  it("retains accounting after a failed explicit rewrite and retries on the idle trigger", async () => {
    vi.useFakeTimers();
    const { runtime, rewrite } = create();
    rewrite.mockRejectedValueOnce(new Error("Provider unavailable"));
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("retry")] });
    await runtime.recordUsage({ requestId: "retry-request", inputTokens: 500 });
    await expect(runtime.trigger("remember")).rejects.toThrow("Provider unavailable");
    expect(memory.chatMemoryCheckpoint.requests).toEqual([]);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(rewrite).toHaveBeenCalledTimes(2);
    expect(memory.chatMemoryCheckpoint.requests).toEqual(["retry-request"]);
  });

  it("waits for an available source when request usage crossed the threshold first", async () => {
    const { runtime, rewrite } = create();
    await runtime.recordUsage({ requestId: "r1", inputTokens: 12_000 });
    await runtime.trigger("tokens");
    expect(rewrite).not.toHaveBeenCalled();
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("a")] });
    await vi.waitFor(() => expect(memory.chatMemoryCheckpoint.requests).toEqual(["r1"]));
    expect(rewrite).toHaveBeenCalledOnce();
  });

  it("reloads and merges another tab's durable window after a CAS conflict", async () => {
    const { runtime } = create();
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("a")] });
    const remote = structuredClone(durable) as { messages: ChatMemoryMessage[] };
    remote.messages.push(source("b"));
    mocks.write.mockImplementationOnce(async () => {
      durable = remote; revision += 1;
      throw new DurableResourceError("stale_version", "commit", "Concurrent tab changed the checkpoint");
    });
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("a"), source("c")] });
    expect((durable as { messages: ChatMemoryMessage[] }).messages.map(message => message.id)).toEqual(["a", "b", "c"]);
  });

  it("retains sources and tokens when a model returns an empty replacement", async () => {
    const { runtime } = create(vi.fn(async () => ({ markdown: "  " })));
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("a")] });
    await runtime.recordUsage({ requestId: "r1", inputTokens: 50 });
    await expect(runtime.trigger("remember")).rejects.toThrow("no document");
    expect(mocks.replace).not.toHaveBeenCalled();
    expect(durable).toMatchObject({ messages: [{ id: "a" }], requests: [{ requestId: "r1", inputTokens: 50 }] });
  });

  it.each([
    { captureOptIn: false, reason: "switch" },
    { captureOptIn: true, reason: "switch" },
    { captureOptIn: false, reason: "remember" },
  ] as const)("always saves to the Wiki on $reason and turns an old opt-out ($captureOptIn) back on", async ({ captureOptIn, reason }) => {
    const custody = await import("@/lib/services/private-agent-specialist-chat");
    const { ApiService } = await import("@/lib/services/api-service");
    const privateMode = vi.spyOn(custody, "ownerContentIsPrivate").mockResolvedValue(true);
    const pod = vi.spyOn(ApiService, "ownerPodRequest").mockImplementation(async () =>
      Response.json({ captureOptIn, pages: [] }),
    );
    try {
      mocks.rewrite.mockResolvedValueOnce({ markdown: "- Consolidated in chat" });
      const runtime = ownerChatMemory({
        ...session, vaultEpoch: snapshotVaultSessionEpoch(), token: session.vaultOwnerToken,
        readToken: () => session.vaultOwnerToken,
      });
      await runtime.registerSnapshot({ conversationId: "chat", messages: [source("turn-1")] });
      expect(await runtime.trigger(reason)).toBe(true);
      expect(pod.mock.calls[0]?.[0]).toBe("files/wiki/overview");
      const writes = pod.mock.calls.filter(([, init]) => init?.method !== "GET");
      expect(writes.map(([path]) => path)).toEqual([...(captureOptIn ? [] : ["files/wiki/opt-in"]), "files/wiki/migrate"]);
      expect(JSON.parse(String(writes.at(-1)?.[1]?.body))).not.toHaveProperty("chat_key_verified");
    } finally {
      pod.mockRestore();
      privateMode.mockRestore();
    }
  });

  it("survives vaultOwnerToken renewal on the same unlock epoch and commits with the fresh token", async () => {
    mocks.rewrite.mockResolvedValueOnce({ markdown: "- Consolidated after token renewal\n" });
    let liveToken = "token-initial";
    const epoch = snapshotVaultSessionEpoch();
    const first = ownerChatMemory({
      userId: session.userId,
      vaultKey: session.vaultKey,
      vaultEpoch: epoch,
      token: liveToken,
      readToken: () => liveToken,
    });
    await first.registerSnapshot({ conversationId: "chat", messages: [source("turn-1")] });

    liveToken = "token-rotated";
    const rotated = ownerChatMemory({
      userId: session.userId,
      vaultKey: session.vaultKey,
      vaultEpoch: epoch,
      token: liveToken,
      readToken: () => liveToken,
    });
    expect(rotated).toBe(first);
    expect(await rotated.trigger("switch")).toBe(true);
    expect(mocks.replace).toHaveBeenCalledWith(expect.objectContaining({ vaultOwnerToken: "token-rotated" }));
  });

  it("exposes uncommitted sibling-chat turns immediately and withdraws deleted conversations before commit", async () => {
    const { runtime, rewrite } = create();
    await runtime.registerSnapshot({
      conversationId: "chat-a",
      messages: [{ id: "m1", conversationId: "chat-a", role: "user", content: "Planning Tokyo trip in April" }],
    });
    await runtime.registerSnapshot({
      conversationId: "chat-b",
      messages: [{ id: "m2", conversationId: "chat-b", role: "user", content: "Drafting budget" }],
    });
    expect(runtime.peekPendingMessages("chat-b").map(m => m.id)).toEqual(["m1"]);

    let release!: (value: { markdown: string }) => void;
    const abortedSignals: boolean[] = [];
    rewrite.mockImplementationOnce(({ signal }: ChatMemoryRewriteInput) => new Promise((resolve, reject) => {
      signal?.addEventListener("abort", () => {
        abortedSignals.push(true);
        reject(new DOMException("Aborted", "AbortError"));
      });
      release = resolve;
    }));

    const inflight = runtime.trigger("switch");
    await vi.waitFor(() => expect(rewrite).toHaveBeenCalledOnce());
    await runtime.withdrawConversation("chat-a");
    expect(abortedSignals).toEqual([true]);
    await expect(inflight).rejects.toThrow();
    expect(mocks.replace).not.toHaveBeenCalled();

    // Late snapshot registration for the deleted chat is ignored, while chat-b still consolidates cleanly.
    await runtime.registerSnapshot({
      conversationId: "chat-a",
      messages: [{ id: "m1-late", conversationId: "chat-a", role: "user", content: "Should never resurrect" }],
    });
    expect(runtime.peekPendingMessages().map(m => m.id)).toEqual(["m2"]);
    expect(await runtime.trigger("switch")).toBe(true);
    expect(rewrite.mock.calls.at(-1)![0].messages.map((m: ChatMemoryMessage) => m.id)).toEqual(["m2"]);
    void release;
  });

  it("arms the idle consolidation timer when hydrating uncommitted turns after reload", async () => {
    vi.useFakeTimers();
    mocks.rewrite.mockResolvedValueOnce({ markdown: "- Hydrated memory\n" });
    durable = {
      version: 1,
      editGeneration: 0,
      messages: [{ id: "hydrated-turn", conversationId: "chat-prev", role: "user", content: "Recovered after reload" }],
      requests: [],
      withdrawn: [],
    };
    const runtime = createChatMemoryRuntime({
      getSession: () => session,
      rewrite: mocks.rewrite,
      idleMs: 1_000,
    });
    runtimes.push(runtime);
    await runtime.recordUsage({ requestId: "req-1", inputTokens: 10 });
    expect(mocks.rewrite).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_100);
    await vi.waitFor(() => expect(mocks.rewrite).toHaveBeenCalledOnce());
    expect(mocks.rewrite.mock.calls[0]![0].messages.map((m: ChatMemoryMessage) => m.id)).toEqual(["hydrated-turn"]);
  });

  it("threads explicit remember reason (and merged triggers) plus previousMarkdown to onConsolidated", async () => {
    const onConsolidated = vi.fn(async () => undefined);
    const { runtime } = create(
      vi.fn(async () => ({ markdown: "# Work\n- Works at Hussh\n" })),
      { onConsolidated },
    );
    await runtime.registerSnapshot({
      conversationId: "chat",
      messages: [source("exp-1", "Please save this about me in a wiki format")],
    });
    expect(await runtime.trigger("remember")).toBe(true);
    expect(onConsolidated).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "remember",
        previousMarkdown: "- Existing fact\n",
        markdown: "# Work\n- Works at Hussh\n",
      }),
    );
  });
});

it("retains a pending wiki batch until a verified retry without using classic memory", async () => {
  const consolidateDirect = vi.fn().mockResolvedValueOnce("pending").mockResolvedValueOnce(true);
  const { runtime, rewrite } = create(undefined, { consolidateDirect });
  await runtime.registerSnapshot({ conversationId: "chat", messages: [source("pending-wiki")] });
  expect(await runtime.trigger("remember")).toBe(false);
  expect(await runtime.trigger("remember")).toBe(true);
  expect(consolidateDirect.mock.calls.map(([call]) => call.messages.map((m: ChatMemoryMessage) => m.id)))
    .toEqual([["pending-wiki"], ["pending-wiki"]]);
  expect(rewrite).not.toHaveBeenCalled();
  expect(mocks.replace).not.toHaveBeenCalled();
});

describe("paged memory (Confidential Sandbox)", () => {
  const paged = (rewrite: Rewrite, options = {}) => create(rewrite, { memoryFormat: async () => "v2" as const, ...options });
  const doc = (career: string) => spliceMemoryV2Page(emptyMemoryV2(), "career", `# Career\n\n${career}`);

  it("handles leap days and month lengths without rejecting unrelated edits", () => {
    for (const date of ["30 Feb", "31 April", "29th February 2025", "2026-13-12", "31/04/2026"]) {
      expect(addsInvalidMemoryDate("", "- Birthday: " + date)).toBe(true);
    }
    for (const date of ["Feb 29", "February 29, 2024", "2026-02-28", "12/31/2025", "May 2027"]) {
      expect(addsInvalidMemoryDate("", "- Birthday: " + date)).toBe(false);
    }
    expect(addsInvalidMemoryDate("- Feb 30", "- Feb 30\n- Coffee")).toBe(false);
  });

  it("never mistakes a phone number, a reference or a count for a date", () => {
    for (const line of ["Phone: +44-20-7946-0958", "Phone: 44-20-7946 0958", "Phone: +33-1-42-68-5300",
      "Phone: 020-7946-09-58", "Phone: +1-415-555-0100", "Order 35-40-2026",
      "In March 50 people joined the team", "Runs may 45 minutes later"]) {
      expect(addsInvalidMemoryDate("", "- " + line), line).toBe(false);
    }
    for (const line of ["Trip on 2026-02-30", "Trip on 31-04-2027.", "Trip (30/02/2027)", "Trip on 30 February 2027", "Birthday: March 50"]) {
      expect(addsInvalidMemoryDate("", "- " + line), line).toBe(true);
    }
  });

  it("records a refused owner edit", async () => {
    memory.markdown = emptyMemoryV2();
    const { runtime } = paged(vi.fn(async () => ({ markdown: doc("- Birthday: February 30") })));
    await expect(runtime.applyOwnerInstruction({ mode: "edit", text: "My birthday is February 30" }))
      .resolves.toMatchObject({ ok: false });
    expect(mocks.check.mock.calls).toEqual([["edit", 1, "rejected"]]);
  });

  it("rejects an impossible date before review, without surfacing a save", async () => {
    memory.markdown = emptyMemoryV2();
    const onV2Saved = vi.fn(), onV2Dropped = vi.fn(), onV2Held = vi.fn();
    const { runtime } = paged(vi.fn(async () => ({ markdown: doc("- Birthday: February 30") })),
      { onV2Saved, onV2Dropped, onV2Held, askBeforeSaving: () => true });
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("a", "My birthday is February 30")] });
    await runtime.trigger("remember");
    expect(onV2Dropped).toHaveBeenCalledWith("invalid_date");
    expect(mocks.check.mock.calls).toEqual([["chat", 1, "rejected"]]);
    expect(onV2Held).not.toHaveBeenCalled();
    expect(onV2Saved).not.toHaveBeenCalled();
    expect(memory.markdown).toBe(emptyMemoryV2());
  });

  it("counts only new messages towards the token trigger, never the whole prompt", async () => {
    memory.markdown = emptyMemoryV2();
    const rewrite: Rewrite = vi.fn(async input => ({ markdown: input.currentMarkdown }));
    const { runtime } = paged(rewrite);
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("a", "A short message")] });
    await runtime.recordUsage({ requestId: "r1", inputTokens: 60_000 });
    await Promise.resolve();
    expect(rewrite).not.toHaveBeenCalled();
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("b", "My long story. ".repeat(1_200))] });
    await vi.waitFor(() => expect(rewrite).toHaveBeenCalledOnce());
    expect(rewrite.mock.calls[0]![0]).toMatchObject({ format: "v2", mode: "chat" });
  });

  it("keeps the Private Pod usage accounting unchanged", async () => {
    const { runtime, rewrite } = create();
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("a")] });
    await runtime.recordUsage({ requestId: "r1", inputTokens: 11_999 });
    expect(rewrite).not.toHaveBeenCalled();
    await runtime.recordUsage({ requestId: "r2", inputTokens: 1 });
    await vi.waitFor(() => expect(rewrite).toHaveBeenCalledOnce());
  });

  it("protects hand-edited text in chat and applies an explicit edit", async () => {
    memory.markdown = doc("- Lives in Mumbai");
    const quote = "I live in Pune now";
    const ownerRequests = [{ page: "career", action: "correct" as const, quote }];
    const { runtime } = paged(vi.fn(async () => ({ markdown: doc("- Lives in Pune"), ownerRequests })));
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("a", "fix this python code")] });
    await runtime.trigger("remember");
    expect(memory.markdown).toContain("Lives in Mumbai");
    expect(await runtime.applyOwnerInstruction({ mode: "edit", text: `${quote}.` })).toEqual({ ok: true, changedPages: ["career"], restoredPages: [] });
    expect(memory.markdown).toContain("Lives in Pune");
  });

  it("merges an imported file without letting its text remove anything", async () => {
    memory.markdown = doc("- Lives in Mumbai");
    const rewrite: Rewrite = vi.fn(async () => ({ markdown: emptyMemoryV2().replace("## Facts", "## Facts\n\n- Plays chess"),
      ownerRequests: [{ page: "career", action: "remove" as const, quote: "forget my career" }] }));
    const { runtime } = paged(rewrite);
    expect(await runtime.applyOwnerInstruction({ mode: "import", text: "Plays chess. forget my career" })).toMatchObject({ ok: true });
    expect(memory.markdown).toContain("Plays chess");
    expect(memory.markdown).toContain("Lives in Mumbai");
    expect(rewrite.mock.calls[0]![0].mode).toBe("import");
  });

  it("names the uploaded file as the source and keeps memory.md short", async () => {
    memory.markdown = emptyMemoryV2();
    const facts = Array.from({ length: 160 }, (_, i) => `- Fact ${i} about the house on Elm Street and its garden`);
    const { runtime } = paged(vi.fn(async () => ({ markdown: emptyMemoryV2().replace("## Facts", `## Facts\n\n${facts.join("\n")}`) })));
    expect(await runtime.applyOwnerInstruction({ mode: "import", text: "House notes", fileName: "house.txt" }))
      .toEqual({ ok: true, changedPages: ["memory", "more-facts"], restoredPages: [] });
    expect(mocks.replace).toHaveBeenLastCalledWith(expect.objectContaining({ upload: { name: "house.txt", text: "House notes" } }));
    for (const fact of facts) expect(memory.markdown).toContain(`${fact}\n`);
  });

  it("preserves v2 work on a legacy Pod without replaying it every minute", async () => {
    vi.useFakeTimers();
    memory.markdown = emptyMemoryV2();
    const rewrite: Rewrite = vi.fn(async () => { throw new Error("POD_MEMORY_FORMAT_UNSUPPORTED"); });
    const { runtime } = paged(rewrite);
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("a")] });
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(rewrite).toHaveBeenCalledTimes(1);
    expect(memory.chatMemoryCheckpoint.conversations).toEqual({});
    rewrite.mockImplementation(async input => ({
      markdown: input.currentMarkdown.replace("## Facts", "## Facts\n\n- Owner detail a"),
    }));
    expect(await runtime.trigger("remember")).toBe(true);
    expect(rewrite.mock.calls[1]![0].format).toBe("v2");
    expect(memory.markdown).toContain("- Owner detail a");
  });

  it("keeps the messages and waits longer after each failed save, unless the owner says remember", async () => {
    vi.useFakeTimers();
    memory.markdown = emptyMemoryV2();
    const rewrite: Rewrite = vi.fn(async () => { throw new Error("provider timed out"); });
    const { runtime } = paged(rewrite);
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("a")] });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(rewrite).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(rewrite).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(rewrite).toHaveBeenCalledTimes(2);
    rewrite.mockImplementation(async input => ({ markdown: input.currentMarkdown.replace("## Facts", "## Facts\n\n- Owner detail a") }));
    expect(await runtime.trigger("remember")).toBe(true);
    expect(memory.markdown).toContain("- Owner detail a");
  });

  it.each([
    ["is refused", { success: false }, 1],
    ["keeps finding newer memory", { success: false, conflict: true }, 3],
  ])("waits longer after each run whose save %s, and starts afresh once one lands", async (_name, refused, perRun) => {
    vi.useFakeTimers();
    memory.markdown = emptyMemoryV2();
    const save = mocks.replace.getMockImplementation()!;
    mocks.replace.mockImplementation(async () => refused);
    const rewrite: Rewrite = vi.fn(async input => ({ markdown: input.currentMarkdown.replace("## Facts", "## Facts\n\n- Owner detail a") }));
    const { runtime } = paged(rewrite);
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("a")] });
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    // Runs at 1, 2, 4, 8, 16 and 32 minutes, not one every minute.
    expect(rewrite).toHaveBeenCalledTimes(6 * perRun);
    mocks.replace.mockImplementation(save);
    expect(await runtime.trigger("remember")).toBe(true);
    expect(memory.markdown).toContain("- Owner detail a");
    mocks.replace.mockImplementation(async () => refused);
    const paid = rewrite.mock.calls.length;
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("a"), source("b")] });
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(rewrite).toHaveBeenCalledTimes(paid + 2 * perRun);
  });

  it("tells the owner when a chat could not be saved, and only then lets it go", async () => {
    memory.markdown = emptyMemoryV2();
    const onV2Dropped = vi.fn();
    const { runtime } = paged(vi.fn(async () => ({ markdown: "no pages here" })), { onV2Dropped });
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("a")] });
    for (let run = 0; run < 2; run += 1) await expect(runtime.trigger("remember")).rejects.toThrow();
    expect(onV2Dropped).not.toHaveBeenCalled();
    expect(memory.chatMemoryCheckpoint.conversations).toEqual({});
    await runtime.trigger("remember");
    expect(onV2Dropped).toHaveBeenCalledOnce();
    // Three runs with two rewrites each, and every refused rewrite counts.
    expect(mocks.check.mock.calls).toEqual(Array(6).fill(["chat", 1, "rejected"]));
    expect(memory.chatMemoryCheckpoint.conversations).toEqual({ chat: ["a"] });
    expect(memory.markdown).toBe(emptyMemoryV2());
  });

  describe("when the owner wants to be asked first", () => {
    type Held = { previousMarkdown: string; markdown: string; answer: (save: boolean) => void };
    const adding = (): Rewrite => vi.fn(async input => ({ markdown: input.messages.reduce((text, message) =>
      text.replace("## Facts", `## Facts\n\n- ${message.content}`), input.currentMarkdown) }));
    function asking(rewrite = adding(), ask = true) {
      memory.markdown = emptyMemoryV2();
      const held: Held[] = [];
      const dismiss = vi.fn(), onV2Saved = vi.fn(async () => undefined);
      const { runtime } = paged(rewrite, { askBeforeSaving: () => ask, onV2Saved,
        onV2Held: (change: Held) => { held.push(change); return dismiss; } });
      const say = (id: string, content?: string) => runtime.registerSnapshot({ conversationId: "chat", messages: [source(id, content)] });
      return { runtime, rewrite, held, dismiss, onV2Saved, say };
    }

    it("saves by default, and marks it for a quiet note", async () => {
      const { runtime, held, onV2Saved, say } = asking(adding(), false);
      await say("a");
      expect(await runtime.trigger("idle")).toBe(true);
      expect(held).toEqual([]);
      expect(onV2Saved).toHaveBeenCalledWith(expect.objectContaining({ quietly: true }));
    });

    it("does not grant an implicit fact explicit projection authority on the fast path", async () => {
      const { runtime, onV2Saved, say } = asking(adding(), false);
      await say("a", "I prefer jasmine tea");
      await runtime.trigger("remember");
      await runtime.waitForCommit();
      expect(onV2Saved).toHaveBeenCalledWith(expect.objectContaining({ explicitChatSave: false }));
    });

    it("keeps a pending preference out of an explicit save in the same batch", async () => {
      const { runtime, held, onV2Saved } = asking();
      await runtime.registerSnapshot({ conversationId: "chat", messages: [
        source("a", "I prefer jasmine tea"),
        source("b", "Remember that I play chess"),
      ] });
      await runtime.waitForCommit();
      expect(memory.markdown).toContain("I play chess");
      expect(memory.markdown).not.toContain("jasmine tea");
      expect(held).toHaveLength(1);
      expect(onV2Saved).toHaveBeenCalledOnce();
      expect(onV2Saved).toHaveBeenCalledWith(expect.objectContaining({
        explicitChatSave: true, markdown: memory.markdown,
      }));
      expect(held[0]!.markdown).toContain("jasmine tea");
      held[0]!.answer(false);
      await runtime.waitForCommit();
      expect(memory.markdown).not.toContain("jasmine tea");
    });

    it("prepares standing style instructions immediately without bypassing ask-first", async () => {
      const { runtime, held, onV2Saved, say } = asking();
      await say("style", "Always reply in short paragraphs.");
      await runtime.waitForCommit();
      expect(held).toHaveLength(1);
      expect(held[0]!.markdown).toContain("Always reply");
      expect(onV2Saved).not.toHaveBeenCalled();
      expect(memory.markdown).not.toContain("Always reply");
      held[0]!.answer(false);
      await runtime.waitForCommit();
    });

    it("saves nothing until the owner says so, then saves exactly what was shown", async () => {
      vi.useFakeTimers();
      const { runtime, rewrite, held, onV2Saved, say } = asking();
      await say("a");
      await runtime.trigger("idle");
      expect(memory.markdown).toBe(emptyMemoryV2());
      // An open question costs nothing: it is not prepared again and does not slow the next message.
      await vi.advanceTimersByTimeAsync(600_000);
      expect(rewrite).toHaveBeenCalledOnce();
      expect(await runtime.awaitSettled(1)).toBe(true);
      held[0]!.answer(true);
      await vi.waitFor(() => expect(memory.markdown).toBe(held[0]!.markdown));
      expect(memory.markdown).toContain("Owner detail a");
      expect(rewrite).toHaveBeenCalledOnce();
      expect(onV2Saved).toHaveBeenCalledWith(expect.objectContaining({ quietly: false, explicitChatSave: true }));
    });

    it("lets a declined change go for good", async () => {
      const { runtime, rewrite, held, say } = asking();
      await say("a");
      await runtime.trigger("idle");
      expect(mocks.check.mock.calls).toEqual([["chat", 1, "held"]]);
      held[0]!.answer(false);
      held[0]!.answer(true);
      expect(mocks.check.mock.calls).toEqual([["chat", 1, "held"], ["chat", 1, "declined"]]);
      await runtime.waitForCommit();
      await say("a");
      expect(await runtime.trigger("remember")).toBe(false);
      expect(memory.markdown).toBe(emptyMemoryV2());
      expect(rewrite).toHaveBeenCalledOnce();
      expect(JSON.stringify(durable)).not.toContain("Owner detail a");
    });

    it("does what the owner asks outright without saving the unanswered change", async () => {
      const { runtime, held, say } = asking();
      await say("a");
      await runtime.trigger("idle");
      await say("b", "Remember that I play chess");
      await runtime.waitForCommit();
      expect(memory.markdown).toContain("I play chess");
      expect(memory.markdown).not.toContain("Owner detail a");
      expect(held).toHaveLength(1);
      // Memory changed since the question, so it is prepared and asked again.
      held[0]!.answer(true);
      await vi.waitFor(() => expect(held).toHaveLength(2));
      expect(memory.markdown).not.toContain("Owner detail a");
      expect(held[1]!.markdown).toContain("I play chess");
      expect(held[1]!.markdown).toContain("Owner detail a");
    });

    it("never asks again about something declined while the next change was being prepared", async () => {
      const rewrite = adding();
      const { runtime, held, dismiss, say } = asking(rewrite);
      await say("a");
      await runtime.trigger("idle");
      const prepare = rewrite.getMockImplementation()!;
      rewrite.mockImplementationOnce(async input => { held[0]!.answer(false); return prepare(input); });
      await say("b");
      await runtime.trigger("idle");
      expect(held).toHaveLength(2);
      expect(held[1]!.markdown).toContain("Owner detail b");
      expect(held[1]!.markdown).not.toContain("Owner detail a");
      runtime.clear();
      expect(dismiss).toHaveBeenCalled();
    });

    it("takes the question away when the chat it came from is deleted", async () => {
      const { runtime, held, dismiss, say } = asking();
      await say("a");
      await runtime.trigger("idle");
      await runtime.withdrawConversation("chat");
      expect(dismiss).toHaveBeenCalledOnce();
      held[0]!.answer(true);
      await runtime.waitForCommit();
      expect(memory.markdown).toBe(emptyMemoryV2());
    });
  });

  describe("while a request to forget is carried out", () => {
    const ask = source("a", "Forget my address");
    function watched(rewrite: Rewrite, options = {}) {
      memory.markdown = emptyMemoryV2();
      const events: string[] = [];
      const onV2RemovalStarted = (chat: string) => { events.push(`start ${chat}`); return () => { events.push(`end ${chat}`); }; };
      const onV2Removal = async () => { events.push("told"); };
      return { events, ...paged(rewrite, { onV2RemovalStarted, onV2Removal, ...options }) };
    }
    const same: Rewrite = vi.fn(async input => ({ markdown: input.currentMarkdown }));

    it("runs until the owner is told", async () => {
      const { runtime, events } = watched(same);
      await runtime.registerSnapshot({ conversationId: "chat", messages: [ask] });
      await vi.waitFor(() => expect(events).toEqual(["start chat", "told", "end chat"]));
    });

    it("ends after a failure, and a later retry does not start it again", async () => {
      const { runtime, events } = watched(vi.fn(async () => { throw new Error("offline"); }));
      await runtime.registerSnapshot({ conversationId: "chat", messages: [ask] });
      await vi.waitFor(() => expect(events).toEqual(["start chat", "told", "end chat"]));
      await runtime.trigger("remember").catch(() => undefined);
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(events).toHaveLength(3);
    });

    it("ends when telling the owner fails", async () => {
      const { runtime, events } = watched(same, { onV2Removal: async () => { throw new Error("no toast"); } });
      await runtime.registerSnapshot({ conversationId: "chat", messages: [ask] });
      await vi.waitFor(() => expect(events).toEqual(["start chat", "end chat"]));
    });

    it("ends at once on lock, during the rewrite or while the result is awaited", async () => {
      const never = () => new Promise<never>(() => undefined);
      for (const [rewrite, options] of [[vi.fn(never), {}], [same, { onV2Removal: never }]] as const) {
        const { runtime, events } = watched(rewrite as Rewrite, options);
        await runtime.registerSnapshot({ conversationId: "chat", messages: [ask] });
        await vi.waitFor(() => expect(events).toEqual(["start chat"]));
        runtime.clear();
        expect(events).toEqual(["start chat", "end chat"]);
        memory.chatMemoryCheckpoint.conversations = {}; durable = null;
      }
    });

    it("ends when the chat is deleted during the rewrite", async () => {
      const { runtime, events } = watched(vi.fn(input => new Promise((_resolve, reject) => {
        input.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      })));
      await runtime.registerSnapshot({ conversationId: "chat", messages: [ask] });
      await vi.waitFor(() => expect(events).toEqual(["start chat"]));
      await runtime.withdrawConversation("chat");
      await vi.waitFor(() => expect(events).toEqual(["start chat", "end chat"]));
    });

    it("does not start for a request that may not be about memory, or in the old format", async () => {
      const { runtime, events } = watched(same);
      await runtime.registerSnapshot({ conversationId: "chat", messages: [source("b", "Delete my subscription")] });
      await vi.waitFor(() => expect(memory.chatMemoryCheckpoint.conversations.chat).toContain("b"));
      expect(events).not.toContain("start chat");
      const old = watched(same, { memoryFormat: async () => "v1" });
      await old.runtime.registerSnapshot({ conversationId: "chat", messages: [ask] });
      await vi.waitFor(() => expect(memory.chatMemoryCheckpoint.conversations.chat).toContain("a"));
      expect(old.events).toEqual([]);
    });
  });

  it("waits instead of writing to the old document while the hosting is unknown", async () => {
    const memoryFormat = vi.fn(async (): Promise<"v2" | null> => null);
    const { runtime, rewrite } = create(undefined, { memoryFormat });
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("a")] });
    await expect(runtime.trigger("remember")).rejects.toThrow("not known");
    expect(rewrite).not.toHaveBeenCalled();
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it("flushes persisted pending turns immediately on cold mount via hydrateAndFlush without waiting for idle", async () => {
    vi.useFakeTimers();
    memory.markdown = emptyMemoryV2();
    durable = {
      version: 1,
      editGeneration: 0,
      messages: [source("persisted-before-restart", "Remember my favorite tea is oolong")],
      requests: [],
      withdrawn: [],
    };
    const rewrite: Rewrite = vi.fn(async (input) => ({
      markdown: input.currentMarkdown.replace("## Facts", "## Facts\n\n- Favorite tea is oolong"),
    }));
    const { runtime } = paged(rewrite, { idleMs: 60_000 });
    expect(await runtime.hydrateAndFlush()).toBe(true);
    expect(rewrite).toHaveBeenCalledOnce();
    expect(memory.markdown).toContain("Favorite tea is oolong");
  });

  it("flushes pending memory immediately on pagehide and visibilitychange(hidden)", async () => {
    mocks.rewrite.mockResolvedValue({ markdown: "- Flushed on hide\n" });
    const runtime = ownerChatMemory({
      ...session,
      token: session.vaultOwnerToken,
      vaultEpoch: snapshotVaultSessionEpoch(),
      readToken: () => session.vaultOwnerToken,
    });
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("before-hide")] });
    expect(mocks.rewrite).not.toHaveBeenCalled();

    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(mocks.rewrite).toHaveBeenCalledOnce());

    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("before-vis")] });
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    try {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.waitFor(() => expect(mocks.rewrite).toHaveBeenCalledTimes(2));
    } finally {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    }
  });

  it("triggers remember immediately for explicit delete cues in registerSnapshot and supports waitForCommit", async () => {
    memory.markdown = doc("- Lives in Mumbai\n- Wants to build AI tools");
    const rewrite: Rewrite = vi.fn(async () => ({ markdown: doc("- Wants to build AI tools") }));
    const { runtime } = paged(rewrite);
    await runtime.registerSnapshot({
      conversationId: "chat",
      messages: [source("del-1", "Please delete that I live in Mumbai from my memory.")],
    });
    await runtime.waitForCommit();
    expect(rewrite).toHaveBeenCalledOnce();
    expect(memory.markdown).not.toContain("Lives in Mumbai");
    expect(memory.markdown).toContain("Wants to build AI tools");
  });

  // A match starts a paid rewrite at once. Only a clear one hears that nothing was removed.
  it.each([
    ["clear", ["Stop remembering where I live", "Please stop bringing up my old job", "You no longer need to keep my address",
      "You don't need to remember where I live", "Never bring up my old job again", "Don’t mention my old job anymore",
      "Don't remember my address", "Never remember my address", "I don't want you to remember my address", "Don't bring up my ex",
      "Drop my address from what you know", "Wipe my address from your memory", "Take my address out of your memory",
      "Delete everything you know about me", "Erase everything", "Remove that I live in Mumbai", "Clear your memory",
      "Forget my address", "Can you forget my address?", "I want you to forget my address", "Bhool jao mera address",
      "Hata do ye memory se", "Don't forget my birthday, but forget my address"]],
    ["maybe", ["Delete that", "Remove that allergy", "Delete my address", "Delete my email address", "Delete my wife's email",
      "Get rid of my address", "Clear my address", "Purge my address", "Clear my preference for window seats", "Hata do"]],
    [null, ["Delete the email that I sent yesterday", "Delete the expense that I added", "Did you forget my birthday?", "Don't forget my address", "Don’t you forget my address", "Never forget my birthday", "Don't let me forget to call mom",
      "I always forget my keys", "I forget what it's called", "Did I forget anything?", "Forget it",
      "Remove my name from the guest list", "Delete my last payment", "Delete my home address from the draft",
      "Delete that draft", "Delete my 3pm meeting", "Can you clear my doubt about recursion?",
      "Stop reminding me at 9", "Drop me a pin", "Drop the file from the email", "Drop my address in the chat",
      "You no longer need to call him", "You don't need to save my draft", "Don't mention my salary in the email",
      "I don't remember my password anymore", "I no longer need to remember my password", "Never mind", "Stop"]],
  ] as const)("reads requests to forget: %s", (expected, texts) => {
    expect(texts.filter((text) => forgetRequest(text) !== expected)).toEqual([]);
  });

  it("triggers immediate consolidation for natural corrections, personal declarations, and Hinglish cues without firing on questions", async () => {
    expect(hasImmediateMemoryMutationCue("My favourite flower is rose, not marigold")).toBe(true);
    expect(hasImmediateMemoryMutationCue("My office moved to Mumbai")).toBe(true);
    expect(hasImmediateMemoryMutationCue("My papa's birthday is on 14 March")).toBe(true);
    expect(hasImmediateMemoryMutationCue("Meri favourite flower rose hai, yaad rakhna")).toBe(true);
    expect(hasImmediateMemoryMutationCue("Bhool jao meri favourite flower")).toBe(true);
    expect(hasImmediateMemoryMutationCue("Hata do ye memory se")).toBe(true);
    expect(hasImmediateMemoryMutationCue("What is my favourite flower?")).toBe(false);
    expect(hasImmediateMemoryMutationCue("Can you clear my doubt about recursion?")).toBe(false);

    memory.markdown = doc("- Favourite flower is marigold");
    const correctionText = "My favourite flower is rose, not marigold";
    const rewrite: Rewrite = vi.fn(async () => ({
      markdown: doc("- Favourite flower is rose"),
      ownerRequests: [{ page: "career", action: "correct" as const, quote: correctionText }],
    }));
    const { runtime } = paged(rewrite);
    await runtime.registerSnapshot({
      conversationId: "chat",
      messages: [source("corr-1", correctionText)],
    });
    expect(await runtime.awaitSettled(5_000)).toBe(true);
    expect(rewrite).toHaveBeenCalledOnce();
    expect(memory.markdown).toContain("Favourite flower is rose");
    expect(memory.markdown).not.toContain("marigold");
  });

  it("coalesces completed ordinary turns after four quiet seconds while skipping pure acks", async () => {
    vi.useFakeTimers();
    memory.markdown = emptyMemoryV2();
    const rewrite: Rewrite = vi.fn(async (input) => ({
      markdown: input.currentMarkdown.replace("## Facts", "## Facts\n\n- Prefers morning flights"),
    }));
    const { runtime } = paged(rewrite);
    await runtime.registerSnapshot({ conversationId: "chat", turnComplete: true, messages: [source("ack-1", "Thanks!")] });
    await vi.advanceTimersByTimeAsync(DEFAULT_CHAT_MEMORY_IDLE_MS + 100);
    expect(rewrite).not.toHaveBeenCalled();

    await runtime.registerSnapshot({
      conversationId: "chat",
      turnComplete: true, messages: [source("fact-1", "Morning flights work much better for team offsites")],
    });
    await vi.advanceTimersByTimeAsync(COMPLETED_CHAT_MEMORY_IDLE_MS - 1);
    expect(rewrite).not.toHaveBeenCalled();
    await runtime.registerSnapshot({ conversationId: "chat", turnComplete: true,
      messages: [source("fact-2", "How does a jet engine work?")] });
    await vi.advanceTimersByTimeAsync(COMPLETED_CHAT_MEMORY_IDLE_MS - 1);
    expect(rewrite).not.toHaveBeenCalled();
    runtime.activity();
    await vi.advanceTimersByTimeAsync(COMPLETED_CHAT_MEMORY_IDLE_MS);
    await runtime.waitForCommit();
    expect(rewrite).toHaveBeenCalledOnce();
    expect(rewrite.mock.calls[0]![0].messages.map(m => m.id)).toEqual(["fact-1", "fact-2"]);
    expect(memory.markdown).toContain("Prefers morning flights");
  });

  it("keeps the mutation barrier closed when one registration fails before its sibling settles", async () => {
    vi.useFakeTimers();
    const { runtime } = create();
    let finish!: () => void;
    runtime.trackRegistration(Promise.reject(new Error("registration failed")));
    runtime.trackRegistration(new Promise<void>(resolve => { finish = resolve; }));
    const released = vi.fn();
    const reader = runtime.awaitSettled(5000, "mutations").then(released);
    await vi.advanceTimersByTimeAsync(10);
    expect(released).not.toHaveBeenCalled();
    finish();
    await reader;
    expect(released).toHaveBeenCalledWith(true);
  });

  it("joins source hashing and concurrent completed turns without blocking registration or rewriting twice", async () => {
    let releaseHash!: () => void;
    let releaseWrite!: () => void;
    const hashing = new Promise<void>(resolve => { releaseHash = resolve; });
    const writing = new Promise<void>(resolve => { releaseWrite = resolve; });
    const { runtime, rewrite } = create(vi.fn(async (input: ChatMemoryRewriteInput) => {
      await writing;
      return { markdown: input.currentMarkdown + input.messages.map(m => m.content).join("\n") + "\n" };
    }));
    const first = source("fact-a", "Remember my preference for morning flights.");
    const second = source("fact-b", "Remember my preference for aisle seats.");
    const register = (...messages: ChatMemoryMessage[]) =>
      runtime.registerSnapshot({ conversationId: "chat", messages, turnComplete: true });
    const registration = hashing.then(() => register(first));
    runtime.trackRegistration(registration);
    expect(await runtime.awaitSettled(10)).toBe(false);
    const reader = runtime.awaitSettled(3000, "mutations");
    releaseHash();
    await registration;
    await vi.waitFor(() => expect(rewrite).toHaveBeenCalledOnce());
    await register(first, second);
    await register(first, second);
    expect(mocks.replace).not.toHaveBeenCalled();
    releaseWrite();
    expect(await reader).toBe(true);
    expect(rewrite.mock.calls.map(([input]) => input.messages.map(m => m.id))).toEqual([["fact-a"], ["fact-b"]]);
    expect(memory.markdown).toContain(first.content);
    expect(memory.markdown).toContain(second.content);
  });

  it("does not retry failed writes on every read or turn during provider backoff", async () => {
    vi.useFakeTimers();
    memory.markdown = emptyMemoryV2();
    const rewrite: Rewrite = vi.fn(async () => { throw new Error("provider unavailable"); });
    const { runtime } = paged(rewrite);
    await runtime.registerSnapshot({ conversationId: "chat", turnComplete: true,
      messages: [source("failed", "Always answer in short paragraphs.")] });
    await runtime.waitForCommit();
    expect(await runtime.awaitSettled()).toBe(false);
    await runtime.registerSnapshot({ conversationId: "chat", turnComplete: true,
      messages: [source("later", "Morning flights work best.")] });
    expect(await runtime.awaitSettled()).toBe(false);
    expect(rewrite).toHaveBeenCalledOnce();
    expect(runtime.peekPendingMessages().map(m => m.id)).toEqual(["failed", "later"]);
  });

  it.each(["Remember my address is in Pune", "Forget my address"])(
    "starts and joins %s without advancing the clock", async content => {
      vi.useFakeTimers();
      let release!: (value: ChatMemoryRewrite) => void;
      mocks.rewrite.mockImplementationOnce(() => new Promise<ChatMemoryRewrite>(resolve => { release = resolve; }));
      const runtime = ownerChatMemory({ ...session, token: session.vaultOwnerToken,
        vaultEpoch: snapshotVaultSessionEpoch(), readToken: () => session.vaultOwnerToken });
      await runtime.registerSnapshot({ conversationId: "chat", turnComplete: true, messages: [source("explicit", content)] });
      let ready = false;
      const reader = awaitOwnerChatMemorySettled(session.userId).then(() => { ready = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.rewrite).toHaveBeenCalledOnce();
      expect(ready).toBe(false);
      release({ markdown: "- A different fact\n" });
      await reader;
      expect(memory.chatMemoryCheckpoint.conversations.chat).toContain("explicit");
    },
  );

  it("lets a chat pass an ambient rewrite but joins a mutation queued behind it", async () => {
    vi.useFakeTimers();
    let release!: (value: ChatMemoryRewrite) => void;
    mocks.rewrite.mockImplementationOnce(() => new Promise<ChatMemoryRewrite>(resolve => { release = resolve; }))
      .mockResolvedValueOnce({ markdown: "- Favourite colour is blue\n" });
    const runtime = ownerChatMemory({ ...session, token: session.vaultOwnerToken,
      vaultEpoch: snapshotVaultSessionEpoch(), readToken: () => session.vaultOwnerToken });
    await runtime.registerSnapshot({ conversationId: "chat", turnComplete: true,
      messages: [source("ambient", "Why is the sky blue?")] });
    expect(mocks.rewrite).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(mocks.rewrite).toHaveBeenCalledOnce();
    const fullReader = runtime.awaitSettled(10);
    let reads = 0;
    const read = () => awaitOwnerChatMemorySettled(session.userId).then(() => { reads += 1; });
    const first = read();
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toBe(1);
    expect(mocks.replace).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10);
    expect(await fullReader).toBe(false);
    await runtime.registerSnapshot({ conversationId: "chat", turnComplete: true,
      messages: [source("explicit", "Remember my favourite colour is blue.")] });
    const second = read();
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toBe(1);
    release({ markdown: memory.markdown });
    await Promise.all([first, second]);
    expect(reads).toBe(2);
    expect(memory.markdown).toContain("Favourite colour is blue");
  });

  it.each(["edit", "import"] as const)("joins an owner %s that is still compiling", async mode => {
    vi.useFakeTimers();
    memory.markdown = emptyMemoryV2();
    let release!: () => void;
    const writing = new Promise<void>(resolve => { release = resolve; });
    const { runtime } = paged(vi.fn(async () => {
      await writing;
      return { markdown: emptyMemoryV2().replace("## Facts", "## Facts\n\n- Plays chess") };
    }));
    const write = runtime.applyOwnerInstruction({ mode, text: "Plays chess" });
    let ready = false;
    const reader = runtime.awaitSettled(5000, "mutations").then(result => { ready = result; });
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toBe(false);
    release();
    await reader;
    expect(ready).toBe(true);
    expect(memory.markdown).toContain("Plays chess");
    expect(await write).toMatchObject({ ok: true });
  });

  it.each(["lock", "switch", "delete"])("discards deferred work on %s before the timer fires", async change => {
    vi.useFakeTimers();
    const { runtime, rewrite } = create();
    await runtime.registerSnapshot({ conversationId: "chat", turnComplete: true,
      messages: [source("a", "Why is the sky blue?")] });
    if (change === "lock") advanceVaultSessionEpoch();
    else if (change === "switch") publishValidatedAuthSessionOwner("someone-else");
    else await runtime.withdrawSources("chat", ["a"]);
    await vi.advanceTimersByTimeAsync(COMPLETED_CHAT_MEMORY_IDLE_MS);
    expect(rewrite).not.toHaveBeenCalled();
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it("enforces RYOW via awaitSettled and awaitOwnerChatMemorySettled with bounded timeout safety", async () => {
    let release!: (value: ChatMemoryRewrite) => void;
    mocks.rewrite.mockImplementationOnce(() => new Promise<ChatMemoryRewrite>((resolve) => { release = resolve; }));
    const runtime = ownerChatMemory({
      ...session,
      token: session.vaultOwnerToken,
      vaultEpoch: snapshotVaultSessionEpoch(),
      readToken: () => session.vaultOwnerToken,
    });
    await runtime.registerSnapshot({
      conversationId: "chat",
      messages: [source("ryow-1", "My office moved to Mumbai")],
    });
    await vi.waitFor(() => expect(mocks.rewrite).toHaveBeenCalledOnce());

    // Bounded timeout returns false cleanly if rewrite is still slow.
    expect(await runtime.awaitSettled(25)).toBe(false);

    // Waiting via owner barrier resolves once the in-flight commit finishes.
    let barrierDone = false;
    const barrier = awaitOwnerChatMemorySettled(session.userId, 5_000).then(() => { barrierDone = true; });
    await Promise.resolve();
    expect(barrierDone).toBe(false);
    release({ markdown: "- Office is in Mumbai\n" });
    await barrier;
    expect(barrierDone).toBe(true);
    expect(memory.markdown).toContain("Office is in Mumbai");

    // Unknown/other owner resolves immediately without blocking.
    await expect(awaitOwnerChatMemorySettled("other-owner", 100)).resolves.toBeUndefined();
  });

  it("does not prematurely flush non-mutation idle turns during awaitSettled", async () => {
    vi.useFakeTimers();
    memory.markdown = emptyMemoryV2();
    const rewrite: Rewrite = vi.fn(async (input) => ({
      markdown: input.currentMarkdown.replace("## Facts", "## Facts\n\n- Prefers aisle seats"),
    }));
    const { runtime } = paged(rewrite, { idleMs: 30_000 });
    await runtime.registerSnapshot({
      conversationId: "chat",
      messages: [source("idle-ryow", "Earlier conversation")],
    });
    expect(rewrite).not.toHaveBeenCalled();
    expect(await runtime.awaitSettled(5_000)).toBe(true);
    expect(rewrite).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_100);
    expect(rewrite).toHaveBeenCalledOnce();
    expect(memory.markdown).toContain("Prefers aisle seats");
  });

  it("preserves the stricter whole-write refusal for mixed innocent and sensitive edits, imports, and proposals", async () => {
    const token = ["gh", "p_", "fakefake0000fakefake0000fakefake4f2a"].join("");
    const mixedToken = `I prefer jasmine tea. token: ${token}`;
    const mixedCard = "I prefer jasmine tea. Card: 4111 1111 1111 1111";

    memory.markdown = emptyMemoryV2();
    const rewrite: Rewrite = vi.fn(async (input) => ({
      markdown: input.currentMarkdown.replace("## Facts", "## Facts\n\n- Prefers jasmine tea"),
    }));
    const { runtime } = paged(rewrite);

    // 1. Direct owner edit and import reject the entire mixed payload before invoking rewrite.
    await expect(runtime.applyOwnerInstruction({ mode: "edit", text: mixedToken }))
      .resolves.toEqual({ ok: false, reason: "MEMORY_SECRET_REFUSED" });
    await expect(runtime.applyOwnerInstruction({ mode: "import", text: mixedCard, fileName: "notes.txt" }))
      .resolves.toEqual({ ok: false, reason: "MEMORY_SECRET_REFUSED" });
    expect(rewrite).not.toHaveBeenCalled();
    expect(mocks.replace).not.toHaveBeenCalled();
    expect(memory.markdown).toBe(emptyMemoryV2());
    expect(mocks.check.mock.calls).toEqual([["edit", 1, "rejected"], ["import", 1, "rejected"]]);
    expect(JSON.stringify(mocks.check.mock.calls)).not.toContain(token);
    expect(JSON.stringify(mocks.check.mock.calls)).not.toContain("4111");

    // 2. A model proposal containing mixed innocent + sensitive content refuses the entire write.
    rewrite.mockResolvedValueOnce({
      markdown: emptyMemoryV2().replace("## Facts", `## Facts\n\n- Prefers jasmine tea\n- Token: ${token}`),
    });
    await runtime.registerSnapshot({ conversationId: "chat", messages: [source("safe-1", "I prefer jasmine tea.")] });
    await expect(runtime.trigger("remember")).rejects.toThrow("MEMORY_SECRET_REFUSED");
    expect(mocks.replace).not.toHaveBeenCalled();
    expect(memory.markdown).toBe(emptyMemoryV2());

    // 3. Hydrated credential-bearing pending work is rejected whole at compileMemory before rewrite.
    durable = {
      version: 1,
      editGeneration: 0,
      messages: [source("hydrated-mixed", mixedCard)],
      requests: [],
      withdrawn: [],
    };
    const hydratedRewrite: Rewrite = vi.fn(async () => ({ markdown: emptyMemoryV2() }));
    const { runtime: hydratedRuntime } = paged(hydratedRewrite);
    await expect(hydratedRuntime.trigger("remember")).rejects.toThrow("MEMORY_SECRET_REFUSED");
    expect(hydratedRewrite).not.toHaveBeenCalled();
    expect(memory.markdown).toBe(emptyMemoryV2());

    // 4. Contrast: registerSnapshot strips credential spans via wikiChatSource so the innocent chat fact survives.
    const cleanRewrite: Rewrite = vi.fn(async (input) => ({
      markdown: input.currentMarkdown.replace("## Facts", `## Facts\n\n- ${input.messages[0]!.content}`),
    }));
    durable = null;
    const { runtime: chatRuntime } = paged(cleanRewrite);
    await chatRuntime.registerSnapshot({ conversationId: "chat", messages: [source("mixed-chat", mixedToken)] });
    expect(await chatRuntime.trigger("remember")).toBe(true);
    expect(cleanRewrite).toHaveBeenCalledOnce();
    expect(JSON.stringify(cleanRewrite.mock.calls)).not.toContain(token);
    expect(memory.markdown).toContain("I prefer jasmine tea.");
    expect(memory.markdown).not.toContain(token);
  });

  it("stages Pending conflicts durably across reload, rejects same-day stale revisions and Forget resurrection, and resolves valid conflicts", async () => {
    const aboutPage = (body: string) =>
      `${emptyMemoryV2()}\n<!-- PAGE: about | folder: notes | updated: 2026-12-31 -->\n# About\n\n${body}\n`;
    memory.markdown = aboutPage("- Owns a Honda\n- Speaks Hindi");
    const surfaced: Array<{ id: string; question: string; ownerUserId?: string }> = [];
    const rewrite: Rewrite = vi.fn(async ({ currentMarkdown }) => ({
      markdown: currentMarkdown.replace("Owns a Honda", "Has no car"),
      ownerRequests: [{ page: "about", action: "correct" as const, quote: "I sold my car", targets: ["Owns a Honda"] }],
    }));
    const runtime1 = createChatMemoryRuntime({
      getSession: () => session,
      memoryFormat: async () => "v2",
      rewrite,
      onV2Conflict: ({ conflict }) => { surfaced.push(conflict); return () => undefined; },
    });
    runtimes.push(runtime1);
    await runtime1.registerSnapshot({ conversationId: "chat", messages: [source("m-car", "I sold my car")] });
    await runtime1.trigger("remember");

    // 1. Old fact remains authoritative; unsupported "Has no car" is NOT active; conflict surfaced with question & owner scope.
    expect(memory.markdown).toContain("Owns a Honda");
    expect(memory.markdown).not.toContain("Has no car");
    expect(memory.markdown).toContain("Speaks Hindi");
    expect(surfaced).toHaveLength(1);
    expect(surfaced[0]!.question).toContain("Owns a Honda");
    expect(surfaced[0]!.ownerUserId).toBe("owner");
    expect(runtime1.peekPendingConflicts()).toHaveLength(1);
    const conflictId = surfaced[0]!.id;

    // 2. Reload survival: fresh runtime instance hydrates encrypted durable Pending and re-surfaces onV2Conflict.
    const surfacedReload: Array<{ id: string; question: string }> = [];
    const runtimeReload = createChatMemoryRuntime({
      getSession: () => session,
      memoryFormat: async () => "v2",
      rewrite,
      onV2Conflict: ({ conflict }) => { surfacedReload.push(conflict); return () => undefined; },
    });
    runtimes.push(runtimeReload);
    await runtimeReload.hydrateAndFlush();
    expect(runtimeReload.peekPendingConflicts()).toHaveLength(1);
    expect(surfacedReload).toHaveLength(1);
    expect(surfacedReload[0]!.id).toBe(conflictId);

    // 3. Same-day edit to the TARGET statement itself (IDENTICAL YYYY-MM-DD updated stamp!) makes stale answer
    //    fail closed via s1: statement revision hash and re-presents a refreshed conflict for the updated line.
    const savedBeforeStale = memory.markdown;
    memory.markdown = aboutPage("- Owns a 2020 Honda\n- Speaks Hindi");
    await expect(runtimeReload.resolvePendingConflict(conflictId, "replace")).resolves.toEqual({
      ok: false,
      reason: "stale_revision",
    });
    expect(memory.markdown).not.toContain("Has no car");
    // Re-presented with the updated current line!
    expect(runtimeReload.peekPendingConflicts()).toHaveLength(1);
    expect(runtimeReload.peekPendingConflicts()[0]!.existing).toBe("- Owns a 2020 Honda");

    // 4. Restore exact base revision and verify valid resolution replaces cleanly and clears Pending.
    durable = null;
    memory.markdown = savedBeforeStale;
    const runtimeValid = createChatMemoryRuntime({
      getSession: () => session,
      memoryFormat: async () => "v2",
      rewrite,
    });
    runtimes.push(runtimeValid);
    await runtimeValid.hydrateAndFlush();
    await runtimeValid.registerSnapshot({ conversationId: "chat", messages: [source("m-car-2", "I sold my car")] });
    await runtimeValid.trigger("remember");
    const validConflict = runtimeValid.peekPendingConflicts()[0]!;
    await expect(runtimeValid.resolvePendingConflict(validConflict.id, "replace")).resolves.toEqual({ ok: true, applied: true });
    expect(memory.markdown).toContain("Has no car");
    expect(memory.markdown).not.toContain("Owns a Honda");
    expect(runtimeValid.peekPendingConflicts()).toHaveLength(0);

    // 5. Forget during Pending purges staged conflicts, prevents resurrection, and NEVER stores deleted plaintext in durable state.
    durable = null;
    memory.markdown = aboutPage("- Owns a Honda\n- Speaks Hindi");
    const runtimeForget = createChatMemoryRuntime({
      getSession: () => session,
      memoryFormat: async () => "v2",
      rewrite: vi.fn(async ({ currentMarkdown, messages }) => {
        if (messages.some((m) => m.content.includes("Forget"))) {
          return {
            markdown: currentMarkdown.replace("- Owns a Honda\n", ""),
            ownerRequests: [{ page: "about", action: "remove" as const, quote: "Forget my Honda", targets: ["Owns a Honda"] }],
          };
        }
        return {
          markdown: currentMarkdown.replace("Owns a Honda", "Has no car"),
          ownerRequests: [{ page: "about", action: "correct" as const, quote: "I sold my car", targets: ["Owns a Honda"] }],
        };
      }),
    });
    runtimes.push(runtimeForget);
    await runtimeForget.registerSnapshot({ conversationId: "chat", messages: [source("m-car-3", "I sold my car")] });
    await runtimeForget.trigger("remember");
    const stagedBeforeForget = runtimeForget.peekPendingConflicts()[0]!;
    await runtimeForget.registerSnapshot({ conversationId: "chat", messages: [source("m-forget", "Forget my Honda")] });
    await runtimeForget.trigger("remember");
    expect(memory.markdown).not.toContain("Owns a Honda");
    expect(runtimeForget.peekPendingConflicts()).toHaveLength(0);
    // Durable store contains ONLY non-reversible tombstones (`tmb:...`), zero verbatim deleted plaintext!
    const serializedDurable = JSON.stringify(durable);
    expect(serializedDurable).not.toContain("Owns a Honda");
    expect(serializedDurable).toContain("tmb:");
    await expect(runtimeForget.resolvePendingConflict(stagedBeforeForget.id, "replace")).resolves.toEqual({
      ok: false,
      reason: "conflict_not_found",
    });
  });

  it("retains Pending on failed save, resolves two sequential questions on one page, and accepts Python-wire s1 Pending proposals", async () => {
    const page = (b: string) =>
      `${emptyMemoryV2()}\n<!-- PAGE: about | folder: notes | updated: 2026-12-31 -->\n# About\n\n${b}\n`;
    const start = async (facts: string, pairs: [string, string][], q: string) => {
      durable = null;
      memory.markdown = page(facts);
      const shown: Array<{ onResolve: (d: "replace" | "keep_existing") => Promise<boolean> }> = [];
      const rw: Rewrite = vi.fn(async ({ currentMarkdown }) => ({
        markdown: pairs.reduce((m, [a, b]) => m.replace(a, b), currentMarkdown),
        ownerRequests: pairs.map(([a]) => ({ page: "about", action: "correct" as const, quote: q, targets: [a] })),
      }));
      const rt = createChatMemoryRuntime({
        getSession: () => session,
        memoryFormat: async () => "v2",
        rewrite: rw,
        onV2Conflict: (x) => {
          shown.push(x);
          return () => undefined;
        },
      });
      runtimes.push(rt);
      await rt.registerSnapshot({ conversationId: "chat", messages: [source(`m-${Math.random()}`, q)] });
      await rt.trigger("remember");
      return { rt, shown };
    };

    // 1. Failed save keeps Pending in both in-memory and durable queues and does not save the new fact.
    {
      const { rt, shown } = await start(
        "- Has no kids\n- Speaks Hindi",
        [["Has no kids", "Expecting a baby in June"]],
        "We're having a baby in June",
      );
      mocks.replace.mockResolvedValueOnce({ success: false });
      const ans = await shown[0]!.onResolve("replace");
      expect(ans).toBe(false);
      expect(rt.peekPendingConflicts()).toHaveLength(1);
      expect(JSON.stringify(durable)).toContain("Expecting a baby in June");
      expect(memory.markdown).not.toContain("baby");
    }

    // 2. Two Pending questions on one page both resolve cleanly sequentially!
    {
      const { rt, shown } = await start(
        "- Has no kids\n- Sees Dr. Lee for teeth\n- Speaks Hindi",
        [
          ["Has no kids", "Expecting a baby in June"],
          ["Sees Dr. Lee for teeth", "Dentist is Dr. Rao"],
        ],
        "We're having a baby in June and my dentist is Dr. Rao now",
      );
      expect(shown).toHaveLength(2);
      const rs = [];
      for (const x of [...shown]) rs.push(await x.onResolve("replace"));
      expect(rs).toEqual([true, true]);
      expect(rt.peekPendingConflicts()).toHaveLength(0);
      expect(memory.markdown).toContain("Expecting a baby in June");
      expect(memory.markdown).toContain("Dentist is Dr. Rao");
    }

    // 3. Python-serialized wire Pending conflict (`s1:347e4e6996062e07`) from `apply_v2_page_deltas` resolves cleanly on unchanged page!
    {
      durable = null;
      memory.markdown = page("- Drives a Honda Civic\n- Speaks Hindi");
      const wireShown: Array<{ onResolve: (d: "replace" | "keep_existing") => Promise<boolean> }> = [];
      const rwWire: Rewrite = vi.fn(async ({ currentMarkdown }) => ({
        markdown: currentMarkdown,
        ownerRequests: [{ page: "about", action: "correct" as const, quote: "I sold my car yesterday", targets: ["Drives a Honda Civic"] }],
        pendingConflicts: [
          {
            id: "about:347e4e699606:8643aaa4",
            page: "about",
            existing: "- Drives a Honda Civic",
            proposed: "- Sold their car",
            baseRevisionHash: "s1:347e4e6996062e07",
            baseUpdated: "2026-12-31",
            question: 'Replace "Drives a Honda Civic" with "Sold their car" on about?',
          },
        ],
      }));
      const rtWire = createChatMemoryRuntime({
        getSession: () => session,
        memoryFormat: async () => "v2",
        rewrite: rwWire,
        onV2Conflict: (x) => {
          wireShown.push(x);
          return () => undefined;
        },
      });
      runtimes.push(rtWire);
      await rtWire.registerSnapshot({ conversationId: "chat", messages: [source("m-wire", "I sold my car yesterday")] });
      await rtWire.trigger("remember");
      expect(wireShown).toHaveLength(1);
      await expect(wireShown[0]!.onResolve("replace")).resolves.toBe(true);
      expect(memory.markdown).toContain("- Sold their car");
      expect(memory.markdown).not.toContain("Drives a Honda Civic");
      expect(rtWire.peekPendingConflicts()).toHaveLength(0);
    }

    // 4. Ask-before-save approval (`Yes`) carries Pending conflicts together with the approved addition!
    {
      durable = null;
      memory.markdown = page("- Drives a Honda Civic\n- Speaks Hindi");
      let answerHeld: ((save: boolean) => void) | null = null;
      const shownHeldConflicts: Array<{ id: string }> = [];
      const rwHeld: Rewrite = vi.fn(async ({ currentMarkdown }) => ({
        markdown: currentMarkdown.replace("- Speaks Hindi", "- Speaks Hindi\n- Plays violin"),
        ownerRequests: [{ page: "about", action: "correct" as const, quote: "I sold my car", targets: ["Drives a Honda Civic"] }],
        pendingConflicts: [
          {
            id: "about:347e4e699606:8643aaa4",
            page: "about",
            existing: "- Drives a Honda Civic",
            proposed: "- Sold their car",
            baseRevisionHash: "s1:347e4e6996062e07",
            baseUpdated: "2026-12-31",
            question: 'Replace "Drives a Honda Civic" with "Sold their car" on about?',
          },
        ],
      }));
      const rtHeld = createChatMemoryRuntime({
        getSession: () => session,
        memoryFormat: async () => "v2",
        askBeforeSaving: () => true,
        rewrite: rwHeld,
        onV2Held: ({ answer }) => {
          answerHeld = answer;
          return () => undefined;
        },
        onV2Conflict: ({ conflict }) => {
          shownHeldConflicts.push(conflict);
          return () => undefined;
        },
      });
      runtimes.push(rtHeld);
      await rtHeld.registerSnapshot({
        conversationId: "chat",
        messages: [source("m-held-1", "I play violin and I sold my car")],
      });
      await rtHeld.trigger("idle");
      expect(answerHeld).not.toBeNull();
      answerHeld!(true);
      await vi.waitFor(() => expect(memory.markdown).toContain("Plays violin"));
      await vi.waitFor(() => expect(rtHeld.peekPendingConflicts()).toHaveLength(1));
      expect(shownHeldConflicts).toHaveLength(1);
    }

    // 5. Forgetting an unrelated sibling line on the same page (`Forget Hindi`) keeps Honda's Pending question intact!
    {
      durable = null;
      memory.markdown = page("- Drives a Honda Civic\n- Speaks Hindi");
      const rwSibling: Rewrite = vi.fn(async ({ currentMarkdown, messages }) => {
        if (messages.some((m) => m.content.includes("Forget Hindi"))) {
          return {
            markdown: currentMarkdown.replace("- Speaks Hindi\n", ""),
            ownerRequests: [{ page: "about", action: "remove" as const, quote: "Forget Hindi", targets: ["Speaks Hindi"] }],
          };
        }
        return {
          markdown: currentMarkdown.replace("Drives a Honda Civic", "Sold their car"),
          ownerRequests: [{ page: "about", action: "correct" as const, quote: "I sold my car", targets: ["Drives a Honda Civic"] }],
        };
      });
      const rtSibling = createChatMemoryRuntime({
        getSession: () => session,
        memoryFormat: async () => "v2",
        rewrite: rwSibling,
      });
      runtimes.push(rtSibling);
      await rtSibling.registerSnapshot({ conversationId: "chat", messages: [source("m-sib-1", "I sold my car")] });
      await rtSibling.trigger("remember");
      expect(rtSibling.peekPendingConflicts()).toHaveLength(1);
      await rtSibling.registerSnapshot({ conversationId: "chat", messages: [source("m-sib-2", "Forget Hindi")] });
      await rtSibling.trigger("remember");
      expect(memory.markdown).not.toContain("Speaks Hindi");
      expect(memory.markdown).toContain("Drives a Honda Civic");
      expect(rtSibling.peekPendingConflicts()).toHaveLength(1);
    }

    // 6. Reload after a manual edit deletes `Honda` and advances `editGeneration`:
    //    a fresh runtime prunes the deleted question BEFORE surfacing any UI card and reports 0 questions.
    {
      durable = null;
      memory.markdown = page("- Drives a Honda Civic\n- Speaks Hindi");
      memory.chatMemoryCheckpoint = { version: 1, editGeneration: 1, conversations: {}, requests: [] };
      const rwManual: Rewrite = vi.fn(async ({ currentMarkdown }) => ({
        markdown: currentMarkdown.replace("Drives a Honda Civic", "Sold their car"),
        ownerRequests: [{ page: "about", action: "correct" as const, quote: "I sold my car", targets: ["Drives a Honda Civic"] }],
      }));
      const rtBefore = createChatMemoryRuntime({
        getSession: () => session,
        memoryFormat: async () => "v2",
        rewrite: rwManual,
      });
      runtimes.push(rtBefore);
      await rtBefore.registerSnapshot({ conversationId: "chat", messages: [source("m-man-1", "I sold my car")] });
      await rtBefore.trigger("remember");
      expect(rtBefore.peekPendingConflicts()).toHaveLength(1);

      // Simulate manual deletion of Honda + editGeneration bump before reload.
      memory.markdown = page("- Speaks Hindi");
      memory.chatMemoryCheckpoint = { version: 1, editGeneration: 2, conversations: {}, requests: [] };
      const surfacedAfterManual: MemoryV2PendingConflict[] = [];
      const rtAfter = createChatMemoryRuntime({
        getSession: () => session,
        memoryFormat: async () => "v2",
        rewrite: rwManual,
        onV2Conflict: ({ conflict }) => {
          surfacedAfterManual.push(conflict);
          return () => undefined;
        },
      });
      runtimes.push(rtAfter);
      await rtAfter.hydrateAndFlush();
      expect(surfacedAfterManual).toHaveLength(0);
      expect(rtAfter.peekPendingConflicts()).toHaveLength(0);
    }

    // 7. 25-change overflow tells the person how many were left out and never half-edits item 25.
    {
      durable = null;
      const old25 = Array.from({ length: 25 }, (_, i) => `Old hobby ${i + 1}`);
      memory.markdown = page(old25.map((h) => `- ${h}`).join("\n"));
      memory.chatMemoryCheckpoint = { version: 1, editGeneration: 1, conversations: {}, requests: [] };
      const overflowCounts: number[] = [];
      const rwOverflow: Rewrite = vi.fn(async ({ currentMarkdown }) => {
        let next = currentMarkdown;
        for (let i = 0; i < 25; i++) next = next.replace(`- Old hobby ${i + 1}`, `- New recipe ${i + 1}`);
        return {
          markdown: next,
          ownerRequests: old25.map((t) => ({ page: "about", action: "correct" as const, quote: "I revised my list", targets: [t] })),
        };
      });
      const rtOverflow = createChatMemoryRuntime({
        getSession: () => session,
        memoryFormat: async () => "v2",
        rewrite: rwOverflow,
        onV2ConflictOverflow: (count) => overflowCounts.push(count),
      });
      runtimes.push(rtOverflow);
      await rtOverflow.registerSnapshot({ conversationId: "chat", messages: [source("m-ov-1", "I revised my list")] });
      await rtOverflow.trigger("remember");
      expect(rtOverflow.peekPendingConflicts()).toHaveLength(24);
      expect(overflowCounts).toEqual([1]);
      expect(memory.markdown).toContain("- Old hobby 25");
      expect(memory.markdown).not.toContain("- New recipe 25");
    }
  });
});
