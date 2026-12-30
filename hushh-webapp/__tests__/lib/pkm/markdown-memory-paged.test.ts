// @vitest-environment jsdom
import fs from "node:fs";
import path from "node:path";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ data: null as Record<string, unknown> | null, format: "v2" as "v1" | "v2" }));
const noted = vi.hoisted(() => vi.fn());
const copy = vi.hoisted(() => vi.fn(async (_input: { userId: string; markdown: string; updatedAt: string | null; provenance?: { uploads: unknown } }) => undefined));
vi.mock("@/lib/pkm/memory-format", () => ({ resolveMemoryFormat: async () => store.format, noteStoredMemoryV2: noted }));
vi.mock("@/lib/services/pod-memory-document-sync", () => ({ syncMemoryDocumentToPod: copy }));
vi.mock("@/lib/services/personal-knowledge-model-service", () => ({ PersonalKnowledgeModelService: {
  lookupMutationCommits: vi.fn().mockResolvedValue([{ exists: false, dataVersion: null }]) } }));
vi.mock("@/lib/services/secure-resource-cache-service", () => ({ SecureResourceCacheService: {
  writeRequired: vi.fn().mockResolvedValue(undefined), invalidateResourceRequired: vi.fn().mockResolvedValue(undefined),
  invalidateResource: vi.fn().mockResolvedValue(undefined), listResourceKeys: vi.fn().mockResolvedValue([]), readRequired: vi.fn() } }));
vi.mock("@/lib/services/secure-durable-resource-service", () => ({
  SecureDurableResourceService: { version: vi.fn().mockResolvedValue({ generation: 0, revision: 0 }) },
  subscribeDurableOwnerReset: () => () => {},
}));
vi.mock("@/lib/pkm/pkm-domain-resource", () => ({ PkmDomainResourceService: {
  getStaleFirst: vi.fn(async () => (store.data ? { data: structuredClone(store.data) } : null)) } }));
vi.mock("@/lib/services/pkm-write-coordinator", () => ({ PkmWriteCoordinator: {
  savePreparedDomain: vi.fn(async (params) => {
    const plan = await params.build({ currentDomainData: structuredClone(store.data ?? {}) });
    store.data = structuredClone(plan.domainData);
    return { success: true, updatedAt: "2026-12-18T00:00:00Z", dataVersion: 1 };
  }) } }));

import {
  appendMarkdownMemoryFacts, clearMarkdownMemory, loadMarkdownMemory, loadMemoryV2Revisions, markdownMemoryToAgentContext,
  asksBeforeSavingMemory, loadOlderNotesSource, peekMarkdownMemory, peekMemoryProvenance, replaceChatMarkdownMemory, replaceMarkdownMemoryDocument, setAskBeforeSavingMemory, stageMarkdownMemoryFacts,
} from "@/lib/pkm/markdown-memory";
import { emptyMemoryV2, parseMemoryV2, readMemoryV2Page, spliceMemoryV2Page } from "@/lib/pkm/memory-v2";
import { dispatchLocalPkmDomainChanged } from "@/lib/pkm/pkm-domain-change-events";
import { PkmDomainResourceService } from "@/lib/pkm/pkm-domain-resource";
import { memoryClaimId, readMemoryV3 } from "@/lib/pkm/memory-v3";
import { loadAgentPkmContext } from "@/lib/agent/agent-pkm-memory";
import { saveMemoryPage } from "@/lib/pkm/agent-core-markdown-files";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";

const session = { userId: "owner", vaultKey: "key", vaultOwnerToken: "token" };
const confirmation = { confirmedByUser: true as const, surface: "chat" as const, source: "agent_chat_owner_request" };
const append = (facts: Parameters<typeof appendMarkdownMemoryFacts>[0]["facts"]) =>
  appendMarkdownMemoryFacts({ ...session, facts, confirmation });
const reload = async () => { clearMarkdownMemory(); return (await loadMarkdownMemory(session))!; };
type Slot = { markdown: string; _revisions?: unknown[]; _chat_memory?: unknown; _source_summaries?: unknown };
const slot = () => store.data?._memory_v2 as Slot;
const paged = (markdown: string) => ({ markdown: "", _memory_v2: { markdown } });
const page = (slug_: string) => readMemoryV2Page(slot()?.markdown ?? "", slug_)?.body ?? "";

beforeEach(() => { vi.clearAllMocks(); store.data = null; store.format = "v2"; publishValidatedAuthSessionOwner("owner"); });
afterEach(() => { clearMarkdownMemory(); publishValidatedAuthSessionOwner(null); });

describe("the index and settings beside the pages", () => {
  const index = () => readMemoryV3(store.data?._memory_v3)!;
  const save = async (markdown: string, revisionReason?: "undo" | "older_notes") => replaceMarkdownMemoryDocument({ ...session, markdown,
    expectedMarkdown: (await reload()).markdown, expectedPersisted: true, beforeEffect: async () => undefined, revisionReason });

  it("refreshes after a concurrent cold load and coalesces forced readers", async () => {
    const read = vi.mocked(PkmDomainResourceService.getStaleFirst);
    store.data = paged(spliceMemoryV2Page(emptyMemoryV2(), "memory", "- Current"));
    const cold = loadMarkdownMemory(session);
    const refresh = () => loadMarkdownMemory({ ...session, forceRefresh: true });
    const first = refresh();
    const second = refresh();
    expect(read).toHaveBeenCalledTimes(1);
    await cold;
    const [a, b] = await Promise.all([first, second]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[1]?.[0].forceRefresh).toBe(true);
    expect(a?.markdown).toContain("- Current");
    expect(b).toBe(a);
  });

  it("does not roll back a committed correction when a forced read returns an older revision", async () => {
    await append(["Location: Mumbai"]);
    const current = peekMarkdownMemory("owner")!;
    const read = vi.mocked(PkmDomainResourceService.getStaleFirst);
    read.mockResolvedValueOnce({ data: paged(current.markdown.replace("Mumbai", "Pune")),
      key: { contentRevision: current.dataVersion! - 1 } } as Awaited<ReturnType<typeof read>>);
    const refreshed = await loadMarkdownMemory({ ...session, forceRefresh: true });
    expect(refreshed).toBe(current);
    expect((await loadAgentPkmContext({ ...session, markdownOnly: true })).text).not.toContain("Location: Pune");
  });

  it("refreshes a newer revision even when its timestamp matches the warm copy", async () => {
    await append(["Legal name: Prior"]);
    await loadMarkdownMemory(session);
    const current = peekMarkdownMemory("owner")!;
    store.data = paged(slot().markdown.replace("Legal name: Prior", "Legal name: Current"));
    dispatchLocalPkmDomainChanged({ userId: "owner", domain: "one_memory", operation: "stored",
      updatedAt: current.updatedAt, dataVersion: current.dataVersion! + 1 });
    await vi.waitFor(() => expect(peekMarkdownMemory("owner")?.markdown).toContain("Legal name: Current"));
    expect((await loadAgentPkmContext({ ...session, markdownOnly: true })).text).not.toContain("Legal name: Prior");
  });

  it("follows every save without touching any older copy", async () => {
    const classic = { markdown: "# memory.md\n\n- Classic fact\n", identity_markdown: "- Name: Asha" };
    store.data = { ...classic, ...{ _memory_v2: paged(emptyMemoryV2())._memory_v2 } };
    await append(["Likes tea"]);
    const tea = await memoryClaimId("Likes tea");
    expect(index().claims[tea]).toMatchObject({ source: "app" });
    expect((await save(slot().markdown.replace("- Likes tea", "- Likes coffee"))).success).toBe(true);
    expect(index().tombstones).toEqual([tea]);
    expect(index().claims[await memoryClaimId("Likes coffee")]).toMatchObject({ source: "owner" });
    expect(store.data).toMatchObject(classic);
    // What the owner removed is on hand when older notes are looked through.
    const source = (await loadOlderNotesSource(session))!;
    expect(readMemoryV3(source.index)!.tombstones).toEqual([tea]);
    expect(source.classic.memory).toContain("Classic fact");
  });

  it("tells the agent which file a fact came from, never what the file said", async () => {
    // The agent's test reads the same example (consent-protocol/tests/test_memory_page_tools.py).
    const example = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "..", "consent-protocol/tests/fixtures/memory_provenance_v1.json"), "utf8"));
    await append(["Has two cats"]);
    const before = (await reload()).markdown;
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(example.provenance.uploads[0].compiledAt) });
    try {
      expect((await replaceMarkdownMemoryDocument({ ...session, markdown: before.replace("- Has two cats", `- Has two cats\n- ${example.statement}`),
        expectedMarkdown: before, expectedPersisted: true, beforeEffect: async () => undefined, revisionReason: "owner_import",
        upload: { name: example.fileName, text: example.fileText } })).success).toBe(true);
    } finally { vi.useRealTimers(); }
    await vi.waitFor(() => expect(copy.mock.lastCall![0].provenance).toMatchObject(example.provenance));
    expect(JSON.stringify([store.data, copy.mock.calls])).not.toContain("PRIVATE ORIGINAL");
    // The same after a reload, still there after an unrelated save, and gone with a lock.
    await reload();
    expect(peekMemoryProvenance("owner")).toMatchObject(example.provenance);
    await append(["Speaks Hindi"]);
    await vi.waitFor(() => expect(copy.mock.lastCall![0]).toMatchObject({ markdown: expect.stringContaining("Speaks Hindi"), provenance: example.provenance }));
    clearMarkdownMemory("owner");
    expect(peekMemoryProvenance("owner")).toBeUndefined();
  });

  it("asks before saving only once the owner turns it on, on every device and after any save", async () => {
    await append(["Likes tea"]);
    await reload();
    expect(asksBeforeSavingMemory("owner")).toBe(false);
    expect(await setAskBeforeSavingMemory({ ...session, enabled: true })).toBe(true);
    expect(page("memory")).toContain("- Likes tea");
    clearMarkdownMemory();
    expect(asksBeforeSavingMemory("owner")).toBe(false);
    await append(["Plays chess"]);
    await reload();
    expect(asksBeforeSavingMemory("owner")).toBe(true);
  });

  it("can be turned on before anything was ever saved, and the memory still opens", async () => {
    expect(await setAskBeforeSavingMemory({ ...session, enabled: true })).toBe(true);
    expect((await reload()).markdown).toBe(emptyMemoryV2());
  });

  it("blocks app_feed automatic writes in storage when Ask before saving memory is enabled", async () => {
    await append(["Likes tea"]);
    expect(await setAskBeforeSavingMemory({ ...session, enabled: true })).toBe(true);
    const loaded = await reload();
    const withFeed = spliceMemoryV2Page(loaded.markdown, "feed", "# Feed\n\n- Tea", { folder: "preferences", owner: false });
    await expect(
      replaceChatMarkdownMemory({
        ...session,
        markdown: withFeed,
        expectedMarkdown: loaded.markdown,
        expectedPersisted: true,
        revisionReason: "app_feed",
        confirmation,
        beforeEffect: async () => undefined,
      }),
    ).rejects.toThrow("MEMORY_REVIEW_REQUIRED");
    expect(readMemoryV2Page((await reload()).markdown, "feed")).toBeNull();
  });
});

describe("Confidential Sandbox paged memory store", () => {
  it.each(["soul", "identity", "memory", "style"])("uses the edited %s.md on the next turn without a reload", async (slug) => {
    const before = `# ${slug}.md\n\n- Previous detail`;
    store.data = paged(spliceMemoryV2Page(emptyMemoryV2(), slug, before));
    const turn = () => loadAgentPkmContext({ ...session, markdownOnly: true, requireDecrypted: true });
    expect((await turn()).text).toContain("Previous detail");

    const result = await saveMemoryPage({
      ...session, slug, expectedStoredMarkdown: before, markdown: `# ${slug}.md\n\n- Updated detail`,
      beforeEffect: async () => undefined,
    });
    expect(result.success).toBe(true);
    const next = await turn();
    expect(next.text).toContain("Updated detail");
    expect(next.text).not.toContain("Previous detail");
  });

  it("puts each kind of fact on the right page and never past a page marker", async () => {
    await append(["Likes tea", { text: "Prefers short replies", section: "Preferences" },
      { text: "Call the bank on Monday", section: "Commitments" }, "Legal name: Asha Rao"]);
    expect(page("memory")).toMatch(/## Facts\n\n- Likes tea/);
    expect(page("memory")).toMatch(/## Commitments\n\n- Call the bank on Monday/);
    expect(page("identity")).toMatch(/^# identity\.md\n\n## Owner Profile\n\n- Legal name: Asha Rao/);
    expect(page("identity")).not.toContain("bank");
  });

  it("uses the memory page even when its Facts heading is gone", async () => {
    store.data = paged(spliceMemoryV2Page(spliceMemoryV2Page(emptyMemoryV2(), "memory", "# memory.md\n\n- Old"), "career", "# Career"));
    await append(["Likes tea"]);
    expect(page("memory")).toContain("- Likes tea");
    expect(page("career")).toBe("# Career");
  });

  it("rejects impossible owner dates before publishing a draft or a durable write", async () => {
    const facts = ["Date of birth: 2025-02-29"];
    const rejected = { success: false, message: expect.stringContaining("valid date") };
    expect(await stageMarkdownMemoryFacts({ ...session, facts, confirmation })).toMatchObject(rejected);
    expect(await append(facts)).toMatchObject(rejected);
    expect(store.data).toBeNull();
    expect(peekMarkdownMemory("owner")).toBeNull();
  });

  it("projects the correction in a fresh chat without depending on the language of the question", async () => {
    await append(["Location: Pune"]);
    await append(["Location: Delhi mein"]);
    for (const snapshot of [peekMarkdownMemory("owner")!, await reload()]) {
      const context = markdownMemoryToAgentContext(snapshot).text;
      expect(context).toContain("Location: Delhi mein");
      expect(context).not.toContain("Location: Pune");
    }
  });

  it("updates a profile detail in place instead of leaving two values", async () => {
    await append(["Legal name: Asha"]);
    await append(["Legal name: Asha Rao"]);
    expect(slot().markdown.match(/Legal name/g)).toHaveLength(1);
    expect(page("identity")).toContain("- Legal name: Asha Rao");
  });

  it("uses the current owner label while preserving topic facts and fenced examples", async () => {
    const sample = "```text\n- Legal name: Example\n```";
    const topic = "# Family\n\n- Legal name: Taylor";
    let doc = spliceMemoryV2Page(emptyMemoryV2(), "memory", `# memory.md\n- Legal name: Old\n${sample}`);
    doc = spliceMemoryV2Page(doc, "identity", "# identity.md\n- Legal name: Current");
    store.data = paged(spliceMemoryV2Page(doc, "family", topic));
    const before = markdownMemoryToAgentContext(await reload()).text;
    expect(before).toContain("Legal name: Current");
    expect(before).not.toContain("Legal name: Old");
    await append(["Legal name: Interim", "Legal name: Taylor"]);
    expect(page("identity")).toContain("Legal name: Taylor");
    expect(page("family")).toBe(topic);
    expect(page("memory")).toContain(sample);
    expect(slot().markdown).not.toMatch(/Legal name: (Old|Current|Interim)/);
  });

  it.each(["v1", "v2"] as const)("does not expose an older %s label after deleting the active value", async format => {
    store.format = format;
    const body = "# memory.md\n- Employer: Former\n- Employer: Current";
    store.data = format === "v2" ? paged(spliceMemoryV2Page(emptyMemoryV2(), "memory", body)) : { markdown: body };
    await append([{ text: "", section: "Facts", mutation: { kind: "delete", target: "- Employer: Current" } }]);
    const saved = await reload();
    expect(saved.deletedFactLabels).toContain("employer");
    expect(saved.markdown).not.toContain("Employer:");
  });

  it("keeps legacy identity fallbacks from reviving superseded and removed facts on the next chat", async () => {
    store.format = "v1";
    store.data = { markdown: "- Legal name: Earlier\n- Legal name: Recent\n",
      identity_markdown: "- Legal name: Original\n- Employer: Removed\n- Citizenship: Kept\n",
      _deleted_fact_labels: ["employer"] };
    await reload();
    await append(["Legal name: Current"]);
    expect(store.data.markdown).not.toMatch(/Earlier|Recent/);
    for (const fresh of [false, true]) {
      if (fresh) await reload();
      const turn = await loadAgentPkmContext({ ...session, markdownOnly: true, requireDecrypted: true });
      expect(turn.text).toContain("Legal name: Current");
      expect(turn.text).toContain("Citizenship: Kept");
      expect(turn.text).not.toMatch(/Earlier|Recent|Original|Removed/);
    }
  });

  it("corrects a fact on the page it already lives on", async () => {
    store.data = paged(spliceMemoryV2Page(emptyMemoryV2(), "career", "# Career\n\n- Works at Acme\n- Likes design"));
    await append([{ text: "Works at Hussh", section: "Facts", mutation: { kind: "correct", target: "- Works at Acme" } }]);
    expect(page("career")).toBe("# Career\n\n- Works at Hussh\n- Likes design");
  });

  it("keeps onboarding details saved before the first chat", async () => {
    const first = (await loadMarkdownMemory(session))!;
    expect(first).toMatchObject({ persisted: false, markdown: emptyMemoryV2() });
    expect(markdownMemoryToAgentContext(first).text).toBe("");
    await stageMarkdownMemoryFacts({ ...session, confirmation, completeKycIntake: true,
      facts: ["Legal name: Asha Rao", "Date of birth: 1999-02-03", "Studies design"] });
    await vi.waitFor(() => expect(store.data).not.toBeNull());
    const chat = await reload();
    expect(chat.markdown).toContain("- Legal name: Asha Rao");
    expect(chat.markdown).toContain("- Studies design");
    expect(chat.kycIntakeCompletedAt).toBeTruthy();
  });

  it("starts an existing user fresh exactly once", async () => {
    store.data = { markdown: "# memory.md\n\n## Facts\n\n- Old fact\n", identity_markdown: "Old identity",
      _source_summaries: { [`gmail_receipt_radar:${"a".repeat(64)}`]: { observedAt: "2026-01-01T00:00:00Z", facts: ["Old receipt"] } } };
    const memory = await reload();
    expect(markdownMemoryToAgentContext(memory).text).toBe("");
    expect(memory.sourceSummaries).toEqual({});
    const old = structuredClone(store.data);
    await append(["New fact"]);
    expect(slot().markdown).toContain("New fact");
    expect(JSON.stringify(slot())).not.toContain("Old");
    // The classic document stays exactly as it was, so going back loses nothing.
    expect(store.data).toMatchObject(old);
    expect((await reload()).markdown).toContain("New fact");
  });

  const claim = (key: string, decision: string, text: string) => ({ [key.repeat(64)]: { key: key.repeat(64), decision, text,
    topic: "work", decided_at: "2026-12-01T00:00:00Z", basis: "owner_declaration" } });

  it("carries onboarding answers into the fresh memory, and nothing a chat wrote", async () => {
    store.data = { markdown: "# memory.md\n\n## Facts\n\n- Legal name: Asha Rao\n- Citizenship: India / IN\n- Gym code: blue\n- Likes tea\n- Founded a design studio\n",
      _kyc_intake_completed_at: "2026-12-01T00:00:00Z",
      _chat_memory: { version: 1, editGeneration: 2, conversations: { chat: ["m1"] }, requests: [] },
      _pwm_claims: { ...claim("a", "accepted", "Founded a design studio"), ...claim("b", "rejected", "Plays polo"), ...claim("c", "accepted", "Owns a boat") } };
    const first = await reload();
    expect(first.markdown).toContain("- Legal name: Asha Rao");
    expect(first.markdown).toContain("- Citizenship: India / IN");
    expect(first.markdown).toContain("- Founded a design studio");
    // "Owns a boat" was accepted once and deleted by the owner since.
    expect(first.markdown).not.toMatch(/Gym code|Likes tea|polo|Owns a boat/);
    expect((await reload()).markdown).toBe(first.markdown);
    // Chats already read stay read, so old chats are not poured into the new memory.
    expect(first.chatMemoryCheckpoint?.conversations).toEqual({ chat: ["m1"] });
    await append(["Moved to Pune"]);
    expect(slot()._chat_memory).toMatchObject({ conversations: { chat: ["m1"] } });
    expect(slot().markdown).toContain("- Legal name: Asha Rao");
  });

  it("keeps a whole pasted profile when nothing but setup has written memory", async () => {
    store.data = { markdown: "# memory.md\n\n## Facts\n\n- Date of birth: 1999-02-03\n- Studies design\n- Old receipt\n",
      _kyc_intake_completed_at: "2026-12-01T00:00:00Z",
      _source_summaries: { [`gmail_receipt_radar:${"a".repeat(64)}`]: { observedAt: "2026-01-01T00:00:00Z", facts: ["Old receipt"] } } };
    const { markdown } = await reload();
    expect(markdown).toContain("- Studies design");
    expect(markdown.match(/Date of birth/g)).toHaveLength(1);
    expect(markdown).not.toContain("Old receipt");
  });

  it("uses the stored paged memory even when hosting says otherwise", async () => {
    store.format = "v1";
    store.data = { ...paged(spliceMemoryV2Page(emptyMemoryV2(), "career", "# Career\n\n- Likes design")), markdown: "# memory.md\n\n- Old fact\n" };
    const memory = await reload();
    expect(memory.markdown).toContain("Likes design");
    expect(memory.markdown).not.toContain("Old fact");
    expect(noted).toHaveBeenCalledWith("owner");
  });

  it("gives the sandbox the saved text after every save, and never on a plain read", async () => {
    await reload();
    expect(copy).not.toHaveBeenCalled();
    await append(["Likes tea"]);
    await vi.waitFor(() => expect(copy).toHaveBeenCalledWith({ userId: "owner", markdown: slot().markdown, updatedAt: "2026-12-18T00:00:00Z",
      provenance: { uploads: [], firstSaved: expect.any(Object) } }));
    const before = (await reload()).markdown;
    await replaceMarkdownMemoryDocument({ ...session, markdown: before.replace("Likes tea", "Likes coffee"),
      expectedMarkdown: before, expectedPersisted: true, beforeEffect: async () => {} });
    await vi.waitFor(() => expect(copy.mock.lastCall![0].markdown).toContain("Likes coffee"));
  });

  it("repairs a lost marker, or all of them, instead of resetting memory", async () => {
    await append(["Likes tea"]);
    slot().markdown = slot().markdown.replace(/<!-- PAGE: memory.*-->\n/, "");
    expect((await reload()).markdown).toContain("- Likes tea");
    slot().markdown = "# memory.md\n\n- Likes tea\n";
    const repaired = (await reload()).markdown;
    expect(parseMemoryV2(repaired)).toMatchObject({ ok: true });
    expect(repaired).toContain("- Likes tea");
  });

  it("keeps the pages when an editor save strips the markers, and records the old version", async () => {
    await append(["Likes tea"]);
    const before = (await reload()).markdown;
    const result = await replaceMarkdownMemoryDocument({ ...session, markdown: "# memory.md\n\n- Likes coffee",
      expectedMarkdown: before, expectedPersisted: true, beforeEffect: async () => {} });
    expect(result.success).toBe(true);
    expect(peekMarkdownMemory("owner")!.markdown).toContain("<!-- PAGE: identity -->");
    expect(await loadMemoryV2Revisions(session)).toMatchObject([{ markdown: before, reason: "owner_edit" }]);
  });

  it("leaves an own-cloud owner's classic document alone", async () => {
    store.format = "v1";
    store.data = { markdown: "# memory.md\n\n## Facts\n\n- Old fact\n" };
    await append(["New fact"]);
    expect(store.data.markdown).toBe("# memory.md\n\n## Facts\n\n- Old fact\n\n- New fact\n");
    expect(store.data._memory_v2).toBeUndefined();
    expect(copy).not.toHaveBeenCalled();
  });
});
