// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ undo: vi.fn(), load: vi.fn(), replace: vi.fn(), peek: vi.fn(), pod: vi.fn(),
  toast: Object.assign(vi.fn(), { success: vi.fn(), warning: vi.fn(), error: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@/lib/pkm/markdown-memory", () => ({ loadMarkdownMemory: mocks.load,
  replaceMarkdownMemoryDocument: mocks.undo, replaceChatMarkdownMemory: mocks.replace, peekMarkdownMemory: mocks.peek }));
vi.mock("@/lib/pkm/agent-core-markdown-files", () => ({ clearCoreAgentMarkdownCache: vi.fn(), syncStyleFromMemoryV2: vi.fn() }));
vi.mock("@/lib/agent/agent-pkm-memory", () => ({ clearAgentPkmContext: vi.fn() }));
vi.mock("@/lib/services/api-service", () => ({ ApiService: { ownerPodRequest: mocks.pod } }));
vi.mock("@/lib/auth/firebase-session-owner", () => ({ isFirebaseSessionOwnerCurrent: () => true }));
vi.mock("@/lib/services/secure-durable-resource-service", () => ({
  SecureDurableResourceService: { read: async () => null, write: async () => ({ generation: 0, revision: 1 }),
    version: async () => ({ generation: 0, revision: 0 }) },
  subscribeDurableOwnerReset: () => () => undefined,
}));

import { createChatMemoryRuntime } from "../chat-memory-runtime";
import { SecureDurableResourceService } from "@/lib/services/secure-durable-resource-service";
import {
  isMemoryRemovalRunning, memoryRemovalForAgent, memoryRemovalPlace, reportMemoryRemoval, sayMemoryRemovalsInChat, startMemoryRemoval,
  subscribeMemoryRemovalRunning, type MemoryRemovalNote,
} from "../memory-removal-receipt";
import { emptyMemoryV2, type MemoryV2OwnerRequest } from "@/lib/pkm/memory-v2";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { INTERNAL_APP_NAVIGATION_REQUEST_EVENT } from "@/lib/utils/browser-navigation";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const LATER = "I'll try again soon, or you can remove it yourself in Memory.";
const failed = (why: string, next = LATER) => `I couldn't remove what you asked me to forget. ${why} ${next}`;
const UNSAFE = "The update didn't pass the safety check that protects your other facts, so nothing was changed.";
const GAVE_UP = "I've stopped trying, but you can remove it yourself in Memory.";
const EDITED = "You edited your memory, so I've stopped trying to remove what you asked me to forget. You can check in Memory.";
const REMOVED = "Done, I've removed what you asked me to forget.";
const UPDATED = "I updated your memory, but I can't tell if what you asked me to forget was removed. You can check in Memory.";
const NOTHING = "I didn't remove anything. You can see what I have saved in Memory.";
const FACT = "- Favourite flower is marigold";
let markdown: string;
let checkpoint: unknown;
let unlocked: boolean;
let openConversation: string | null;
let said: MemoryRemovalNote[];
let closeChat: () => void;
let dropped: ReturnType<typeof vi.fn>;
let runtime: ReturnType<typeof createChatMemoryRuntime> | null = null;
const pages = (...facts: string[]) => emptyMemoryV2().replace("## Facts", `## Facts\n\n${facts.join("\n")}`);
const toasts = () => [mocks.toast, mocks.toast.success, mocks.toast.warning, mocks.toast.error]
  .flatMap((toast) => toast.mock.calls.map(([text]) => text as string));
const heard = () => [...said.map(({ text }) => text), ...toasts()];

type Rewrite = (current: string) => string | Promise<string>;
/** The real chat memory run, the real report and the real sandbox copy. */
const start = (rewrite: Rewrite, ownerRequests: MemoryV2OwnerRequest[] = []) =>
  runtime = createChatMemoryRuntime({
    getSession: () => ({ userId: "owner", vaultKey: "key", vaultOwnerToken: "token" }),
    memoryFormat: async () => "v2",
    onV2RemovalStarted: startMemoryRemoval,
    onV2Removal: (result) => reportMemoryRemoval("owner", result, () => unlocked),
    onV2Dropped: dropped as (reason: string) => void,
    rewrite: async ({ currentMarkdown }) => ({ markdown: await rewrite(currentMarkdown), ownerRequests }),
  });

/** One owner message through it. */
async function say(content: string, rewrite: Rewrite, ownerRequests: MemoryV2OwnerRequest[] = []) {
  const run = start(rewrite, ownerRequests);
  await run.registerSnapshot({ conversationId: "chat",
    messages: [{ id: content, conversationId: "chat", role: "user", content }] });
  await run.trigger("remember").catch(() => undefined);
}

beforeEach(() => {
  vi.clearAllMocks();
  unlocked = true;
  said = [];
  openConversation = "chat";
  closeChat = sayMemoryRemovalsInChat((note) => {
    if (note.conversationId !== openConversation) return false;
    said.push(note);
    return true;
  });
  dropped = vi.fn();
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
afterEach(() => { closeChat(); runtime?.clear(); runtime = null; expect(isMemoryRemovalRunning("chat")).toBe(false); advanceVaultSessionEpoch(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe("what the app says after One is asked to forget something", () => {
  const forget = (current: string) => current.replace(`${FACT}\n`, "");

  it("offers Undo while the chat is open and restores just the forgotten item", async () => {
    const previousMarkdown = markdown;
    markdown = forget(markdown);
    const getSession = () => ({ userId: "owner", vaultKey: "key", vaultOwnerToken: "token" });
    await reportMemoryRemoval("owner", { conversationId: "chat", request: "Forget my favourite flower",
      clear: true, previousMarkdown, markdown, removalPages: ["memory"] }, () => unlocked, getSession);
    expect(said[0]?.text).toBe(REMOVED);
    const [title, { action }] = mocks.toast.mock.calls[0]!;
    expect(title).not.toContain("marigold");
    expect(action.label).toBe("Undo forget");
    markdown = pages("- Lives in Pune", "- Plays chess");
    mocks.undo.mockResolvedValueOnce({ success: true });
    action.onClick();
    await vi.waitFor(() => expect(mocks.toast.success).toHaveBeenCalled());
    const write = mocks.undo.mock.calls[0]![0];
    expect(write).toMatchObject({ expectedMarkdown: markdown, revisionReason: "undo" });
    expect(write.markdown).toContain("- Plays chess");
    expect(write.markdown).toContain(FACT);
    expect(memoryRemovalForAgent("chat")).toContain("undid the removal");
  });

  it("does not offer to reverse another change bundled with a removal", async () => {
    const previousMarkdown = markdown;
    markdown = pages("- Plays chess", "- Lives in Pune");
    await reportMemoryRemoval("owner", { conversationId: "chat", request: "Forget my favourite flower",
      clear: true, previousMarkdown, markdown, removalPages: ["memory"] }, () => unlocked,
      () => ({ userId: "owner", vaultKey: "key", vaultOwnerToken: "token" }));
    expect(said[0]?.text).toBe(REMOVED);
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it("confirms only after the private agent stored the memory without the fact", async () => {
    let answer!: (response: Response) => void;
    mocks.pod.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    await say("Forget my favourite flower", forget);
    await vi.waitFor(() => expect(mocks.pod).toHaveBeenCalledOnce());
    expect(JSON.parse(mocks.pod.mock.calls[0]![1].body).markdown).not.toContain("marigold");
    expect(heard()).toEqual([]);
    expect(isMemoryRemovalRunning("chat")).toBe(true);
    expect(isMemoryRemovalRunning("other")).toBe(false);
    const changed = vi.fn();
    const unsubscribe = subscribeMemoryRemovalRunning(changed);
    answer(new Response('{"stored":true}'));
    await vi.waitFor(() => expect(heard()).toEqual([REMOVED]));
    await vi.waitFor(() => expect(isMemoryRemovalRunning("chat")).toBe(false));
    expect(changed).toHaveBeenCalledOnce();
    unsubscribe();
    expect(memoryRemovalForAgent("chat")).toContain(REMOVED);
    expect(memoryRemovalForAgent("other")).toBe("");
  });

  it.each([
    ["refuses", async () => new Response("{}", { status: 404 })],
    ["kept a newer copy", async () => new Response('{"stored":false}')],
    ["gives an unreadable answer", async () => new Response("<html>")],
  ])("does not confirm when the private agent %s", async (_case, reply) => {
    mocks.pod.mockImplementation(reply);
    await say("Forget my favourite flower", forget);
    await vi.waitFor(() => expect(said).toHaveLength(1));
    expect(mocks.pod).toHaveBeenCalled();
    expect(heard()).toEqual(["I've removed what you asked me to forget, but your private agent hasn't confirmed it yet. I may still mention it."]);
    expect(toasts()).toEqual([]);
  });

  it("says it in a few words with a way to Memory when that chat is not open", async () => {
    closeChat();
    mocks.pod.mockImplementation(async () => new Response("{}", { status: 404 }));
    await say("Forget my favourite flower", forget);
    await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalledExactlyOnceWith(
      "Removed, but your private agent hasn't confirmed it yet.",
      { action: expect.objectContaining({ label: "Open Memory" }) }));
  });

  it("says so once when the removal could not be saved", async () => {
    await say("Forget my favourite flower", () => { throw new Error("offline"); });
    await vi.waitFor(() => expect(said).toHaveLength(1));
    await runtime!.trigger("remember").catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve));
    expect(heard()).toEqual([failed("Something went wrong.")]);
    expect(said[0]!.failed).toBe(true);
    expect(mocks.pod).not.toHaveBeenCalled();
    // A second request that fails is news, even while the first still waits.
    await runtime!.registerSnapshot({ conversationId: "chat",
      messages: [{ id: "later", conversationId: "chat", role: "user", content: "Drop my address from what you know" }] });
    await runtime!.trigger("remember").catch(() => undefined);
    await vi.waitFor(() => expect(said).toHaveLength(2));
  });

  it.each([["another conversation is open", "other"], ["no chat is open", null]])(
    "uses a toast when %s", async (_case, open) => {
      if (open) openConversation = open; else closeChat();
      await say("Forget my favourite flower", () => { throw new Error("offline"); });
      await vi.waitFor(() => expect(toasts()).toEqual(["One couldn't update your memory."]));
      expect(said).toEqual([]);
      const { action } = mocks.toast.error.mock.calls[0]![1];
      expect(action.label).toBe("Open Memory");
      const opened = vi.fn();
      window.addEventListener(INTERNAL_APP_NAVIGATION_REQUEST_EVENT, opened, { once: true });
      action.onClick();
      expect(opened.mock.calls[0]![0].detail).toEqual({ href: "/one/files?folder=personal-wiki" });
    });

  it("says nothing was removed when the memory still holds every fact", async () => {
    await say("Forget my shoe size", (current) => current);
    await vi.waitFor(() => expect(heard()).toHaveLength(1));
    expect(heard()[0]).toBe(NOTHING);
  });

  it.each([
    ["part of a line", "Forget that I like marigold", ["Likes roses, lilies and marigold"], ["Likes roses and lilies"], REMOVED],
    ["a line cut and reworded", "Forget my street", ["Lives at 12 Main Street, Pune"], ["Lives in Pune"], REMOVED],
    ["a fact, while another is added", "Forget my favourite flower", ["Favourite flower is marigold"], ["Favourite colour is blue"], REMOVED],
    ["a fact whose words are used elsewhere", "Stop remembering where I live",
      ["Lives in Pune", "Works in Pune", "Sister lives in Delhi"], ["Works in Pune", "Sister lives in Delhi"], REMOVED],
    ["two facts merged", "Forget my shoe size", ["Lives in Pune", "Works in Pune"], ["Lives and works in Pune"], NOTHING],
    ["a fact that another line still seems to hold", "Forget that I like tea",
      ["Likes tea", "Mother likes tea"], ["Mother likes tea"], UPDATED],
    ["a fact replaced by a longer one", "Forget where I live. My sister lives in Pune",
      ["Lives in Pune"], ["Sister lives in Pune"], UPDATED],
    ["a fact split", "Forget my shoe size", ["Likes roses and lilies"], ["Likes roses", "Likes lilies"], NOTHING],
    ["an unrelated line trimmed", "Forget my shoe size", ["Works at Acme now"], ["Works at Acme"], NOTHING],
    ["the asked fact kept", "Forget my job at Acme", ["Works at Acme now"], ["Works at Acme"], UPDATED, true],
    ["a fact in other words, vouched for", "Forget my old job", ["Drives a van for Acme"], [], 'Done, I\'ve removed "Drives a van for Acme" from your memory.', true],
    ["a fact in other words, not vouched for", "Forget my old job", ["Drives a van for Acme"], [], NOTHING],
  ] as const)("reports %s", async (_case, ask, before, after, expected, vouched?: boolean) => {
    const page = (facts: readonly string[]) => pages(...facts.map((fact) => `- ${fact}`), "- Speaks Hindi");
    markdown = page(before);
    await say(ask, () => page(after), vouched ? [{ page: "memory", action: "remove", quote: ask }] : []);
    await vi.waitFor(() => expect(heard()).toEqual([expected]));
  });

  it("shows nothing once the vault is locked", async () => {
    let answer!: (response: Response) => void;
    mocks.pod.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    await say("Forget my favourite flower", forget);
    await vi.waitFor(() => expect(mocks.pod).toHaveBeenCalledOnce());
    unlocked = false;
    answer(new Response('{"stored":true}'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(heard()).toEqual([]);
  });

  it("does not call a saved removal failed when a later step fails", async () => {
    const load = mocks.load.getMockImplementation()!;
    mocks.load.mockImplementation(async () => {
      if (mocks.replace.mock.calls.length) throw new Error("offline");
      return load();
    });
    await say("Forget my favourite flower", forget);
    await vi.waitFor(() => expect(said).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(heard()).toEqual([REMOVED]);
  });

  it("still reports a batch that was given up when it held a request to forget", async () => {
    await say("Forget my favourite flower. I also moved to Goa.", () => "not a memory document");
    for (let run = 0; run < 2; run += 1) await runtime!.trigger("remember").catch(() => undefined);
    await vi.waitFor(() => expect(said).toHaveLength(2));
    expect(dropped).not.toHaveBeenCalled();
    expect(heard()).toEqual([failed(UNSAFE), failed(UNSAFE, GAVE_UP)]);
  });

  it.each([
    ["POD_DEVICE_OFFLINE", "This device couldn't reach your private agent. Check your internet connection."],
    ["POD_ADMISSION_REFUSED:503", "Your private agent didn't answer."],
    ["Failed to fetch", "Your private agent didn't answer."],
    ["OWNER_AI_KEY_REFUSED", "Your AI provider refused your key. Check it in your AI settings."],
    ["OWNER_AI_QUOTA_EXCEEDED", "Your AI provider says your key is out of quota for now."],
    ["MEMORY_REWRITE_UNAVAILABLE", "The AI that updates your memory didn't answer."],
    ["MEMORY_REWRITE_FAILED_503", "The AI that updates your memory didn't answer."],
    ["secret detail from a server", "Something went wrong."],
  ])("gives the reason for %s", async (code, why) => {
    await say("Forget my favourite flower", () => { throw new Error(code); });
    await vi.waitFor(() => expect(heard()).toEqual([failed(why)]));
    expect(memoryRemovalForAgent("chat")).toContain(why);
  });

  it("explains when the private agent cannot accept the memory format", async () => {
    await say("Forget my favourite flower", () => { throw new Error("POD_MEMORY_FORMAT_UNSUPPORTED"); });
    await vi.waitFor(() => expect(heard()).toEqual([failed(
      "Your private agent needs an update to save this memory format.",
      "I'll try again later, or you can remove it yourself in Memory.",
    )]));
  });

  it("says the memory could not be saved, then that a later try worked", async () => {
    mocks.replace.mockImplementationOnce(async () => ({ success: false }));
    await say("Forget my favourite flower", forget);
    await vi.waitFor(() => expect(heard()).toEqual([failed("The change couldn't be saved.")]));
    await runtime!.trigger("remember");
    await vi.waitFor(() => expect(said.at(-1)!.text).toBe(REMOVED));
    expect(memoryRemovalForAgent("chat")).not.toContain("couldn't");
  });

  it("says when the memory kept changing somewhere else", async () => {
    mocks.replace.mockImplementation(async () => ({ success: false, conflict: true }));
    await say("Forget my favourite flower", forget);
    await vi.waitFor(() => expect(heard()).toEqual([failed("Your memory was being changed somewhere else at the same time.")]));
  });

  describe("when the owner edits memory by hand meanwhile", () => {
    const editByHand = (next: string) => { markdown = next; checkpoint = { version: 1, editGeneration: 1, conversations: {}, requests: [] }; };
    const asExpected = async (params: { markdown: string; checkpoint: unknown; expectedMarkdown: string }) => {
      if (params.expectedMarkdown !== markdown) return { success: false, conflict: true };
      markdown = params.markdown; checkpoint = params.checkpoint;
      return { success: true };
    };

    it("says the request was given up when that happened during the rewrite", async () => {
      mocks.replace.mockImplementation(asExpected);
      await say("Forget my favourite flower", (current) => { editByHand(pages(FACT)); return forget(current); });
      await vi.waitFor(() => expect(heard()).toEqual([EDITED]));
      expect(said[0]).toMatchObject({ failed: false, textRightAfter: EDITED });
      expect(markdown).toContain("marigold");
    });

    it.each([
      ["was removed by hand", "- Office address is 1 Main Road"],
      ["is still saved", "- Lives in Pune"],
    ])("says once that the promised retry stopped when the fact %s", async (_case, left) => {
      await say("Forget where I live", () => { throw new Error("offline"); });
      await vi.waitFor(() => expect(said).toHaveLength(1));
      editByHand(pages(left));
      await runtime!.trigger("remember").catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 20));
      await runtime!.trigger("remember").catch(() => undefined);
      expect(heard()).toEqual([failed("Something went wrong."), EDITED]);
    });

    it("says so after a reload too", async () => {
      vi.spyOn(SecureDurableResourceService, "read").mockResolvedValueOnce({ generation: 0, revision: 1, value: { version: 1,
        editGeneration: 0, requests: [], withdrawn: [],
        messages: [{ id: "old", conversationId: "chat", role: "user", content: "Forget where I live" }] } });
      editByHand(pages(FACT));
      await start(forget).hydrateAndFlush();
      await vi.waitFor(() => expect(heard()).toEqual([EDITED]));
    });

    it("uses a short toast that is not an error when that chat is not open", async () => {
      mocks.replace.mockImplementation(asExpected);
      openConversation = "other";
      await say("Forget my favourite flower", (current) => { editByHand(pages(FACT)); return forget(current); });
      await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalledExactlyOnceWith(
        "You edited your memory, so One stopped its own change.", { action: expect.objectContaining({ label: "Open Memory" }) }));
      expect(heard()).toHaveLength(1);
    });
  });

  it("says \"that\" only for the chat to use right after the request", async () => {
    await say("Forget my favourite flower", forget);
    await vi.waitFor(() => expect(said).toHaveLength(1));
    expect(said[0]).toMatchObject({ text: REMOVED, request: "Forget my favourite flower",
      textRightAfter: "Done, I've removed that from your memory." });
    expect(memoryRemovalForAgent("chat")).toContain(REMOVED);
  });

  it("also says so when a request that may not be about memory failed", async () => {
    await say("Delete my shoe size", () => { throw new Error("MEMORY_REWRITE_UNAVAILABLE"); });
    await vi.waitFor(() => expect(heard()).toEqual([
      "I couldn't update your memory. The AI that updates your memory didn't answer. I'll try again soon, or you can change it yourself in Memory."]));
  });

  it("tells what the promised retry found, even for a request that may not be about memory", async () => {
    mocks.replace.mockImplementationOnce(async () => ({ success: false }));
    await say("Delete my hat size", (markdown) => markdown);
    await vi.waitFor(() => expect(heard()).toHaveLength(1));
    await runtime!.trigger("remember");
    await vi.waitFor(() => expect(heard()).toEqual([
      "I couldn't update your memory. The change couldn't be saved. I'll try again soon, or you can change it yourself in Memory.", NOTHING]));
  });

  it("answers each chat about its own request", async () => {
    const heardIn = (chat: string) => said.filter((note) => note.conversationId === chat).map(({ text }) => text);
    openConversation = null;
    closeChat();
    closeChat = sayMemoryRemovalsInChat((note) => { said.push(note); return true; });
    mocks.replace.mockImplementationOnce(async () => ({ success: false }));
    await say("Forget my favourite flower", forget, [{ page: "memory", action: "remove", quote: "Forget my favourite flower" }]);
    await vi.waitFor(() => expect(said).toHaveLength(1));
    await runtime!.registerSnapshot({ conversationId: "second",
      messages: [{ id: "later", conversationId: "second", role: "user", content: "Forget my shoe size" }] });
    await runtime!.trigger("remember");
    await vi.waitFor(() => expect(heardIn("chat")).toEqual([failed("The change couldn't be saved."), REMOVED]));
    await vi.waitFor(() => expect(heardIn("second")).toEqual([UPDATED]));
    expect(memoryRemovalForAgent("chat")).toContain(REMOVED);
    expect(memoryRemovalForAgent("second")).toContain(UPDATED);
  });

  it.each(["Delete that", "Delete my subscription"])("does not answer %j with what memory holds", async (ask) => {
    await say(ask, (current) => current);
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

describe("where the line goes", () => {
  const user = (id: string) => ({ id, role: "user", status: "done" });
  const one = (id: string, status = "done") => ({ id, role: "assistant", status });
  // Said under the reply "a2", saved as "s2".
  const spot = { after: new Set(["u1", "a1", "u2", "a2", "s2"]), last: new Set(["a2", "s2"]) };

  it.each([
    ["stays under its reply", [user("u2"), one("a2"), user("u3"), one("a3")], "a2"],
    ["stays under its reply after a reload", [user("x"), one("s2"), user("y"), one("z")], "s2"],
    ["goes to the reply written again", [one("a1"), user("u2"), one("a2b"), user("u3")], "a2b"],
    ["waits under the request while that reply is being written", [one("a1"), user("u2"), one("a2b", "streaming")], "u2"],
    ["stays under the request when the reply is deleted", [one("a1"), user("u2"), user("u3"), one("a3")], "u2"],
    ["goes to the end when only an older reply is recognised", [one("a1"), user("x"), one("y")], null],
    ["goes to the end when nothing is recognised", [user("x"), one("y")], null],
  ])("%s", (_case, messages, place) => {
    expect(memoryRemovalPlace(spot, messages)).toBe(place);
  });
});

describe("paraphrase removal naming and Undo toast", () => {
  it("names the exact deleted fact in BOTH the chat receipt and Undo toast on zero-word-overlap paraphrase removal", async () => {
    const page = (facts: readonly string[]) => pages(...facts.map((fact) => `- ${fact}`), "- Speaks Hindi");
    markdown = page(["Drives a van for Acme"]);
    const run = createChatMemoryRuntime({
      getSession: () => ({ userId: "owner", vaultKey: "key", vaultOwnerToken: "token" }),
      memoryFormat: async () => "v2",
      onV2RemovalStarted: startMemoryRemoval,
      onV2Removal: (result) => reportMemoryRemoval(
        "owner",
        result,
        () => unlocked,
        () => ({ userId: "owner", vaultKey: "key", vaultOwnerToken: "token" }),
      ),
      rewrite: async () => ({
        markdown: page([]),
        ownerRequests: [{ page: "memory", action: "remove", quote: "Forget my old job" }],
      }),
    });
    runtime = run;
    await run.registerSnapshot({
      conversationId: "chat",
      messages: [{ id: "m-job", conversationId: "chat", role: "user", content: "Forget my old job" }],
    });
    await run.trigger("remember").catch(() => undefined);
    await vi.waitFor(() =>
      expect(said.map((s) => s.text)).toEqual(['Done, I\'ve removed "Drives a van for Acme" from your memory.']),
    );
    expect(mocks.toast).toHaveBeenCalledWith(
      "Removed: Drives a van for Acme",
      expect.objectContaining({ action: expect.objectContaining({ label: "Undo forget" }) }),
    );
  });
});
