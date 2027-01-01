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
      provenance: { uploads: [], firstSaved: expect.any(Object) }, pageSensitivity: {} }));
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

  it("scrubs forgotten facts from all saved revisions and blocks restore from resurrecting them", async () => {
    await append(["Likes tea", "Plays Racing Sim 2"]);
    const before = (await reload()).markdown;
    const withoutGame = before.replace("- Plays Racing Sim 2\n", "");
    const forgot = await replaceMarkdownMemoryDocument({
      ...session,
      markdown: withoutGame,
      expectedMarkdown: before,
      expectedPersisted: true,
      beforeEffect: async () => {},
    });
    expect(forgot.success).toBe(true);
    const revs = await loadMemoryV2Revisions(session);
    expect(revs.length).toBeGreaterThan(0);
    for (const rev of revs) {
      expect(rev.markdown).not.toContain("Racing Sim 2");
    }
    const restored = await replaceMarkdownMemoryDocument({
      ...session,
      markdown: before,
      expectedMarkdown: (await reload()).markdown,
      expectedPersisted: true,
      revisionReason: "restore",
      beforeEffect: async () => {},
    });
    expect(restored.success).toBe(true);
    expect(restored.markdown).not.toContain("Racing Sim 2");
    expect(restored.markdown).toContain("Likes tea");
  });

  it("handles mixed forget+add by scrubbing equivalent spellings across revisions and blocking undo", async () => {
    await append(["Likes tea", "Plays Racing Sim 2!"]);
    const rev1 = (await reload()).markdown;
    const rev2Edit = rev1.replace("- Plays Racing Sim 2!\n", "- plays racing sim 2\n- Drinks matcha\n");
    expect((await replaceMarkdownMemoryDocument({
      ...session,
      markdown: rev2Edit,
      expectedMarkdown: rev1,
      expectedPersisted: true,
      beforeEffect: async () => {},
    })).success).toBe(true);
    const beforeMixed = (await reload()).markdown;
    // Mixed Forget + Add: removes Racing Sim 2 AND adds Pottery class in one turn.
    const afterMixed = beforeMixed.replace("- plays racing sim 2\n", "- Started a pottery class\n");
    const mixed = await replaceMarkdownMemoryDocument({
      ...session,
      markdown: afterMixed,
      expectedMarkdown: beforeMixed,
      expectedPersisted: true,
      revisionReason: "owner_edit",
      forget: true,
      beforeEffect: async () => {},
    });
    expect(mixed.success).toBe(true);
    const revs = await loadMemoryV2Revisions(session);
    expect(revs.length).toBeGreaterThanOrEqual(2);
    for (const rev of revs) {
      expect(rev.markdown.toLowerCase()).not.toContain("racing sim 2");
    }
    // Undo is rejected BEFORE writing when the deletion fence would strip the intended restoration
    // so shortened or surviving items are never lost and Undo never announces false success.
    const beforeUndo = (await reload()).markdown;
    const undone = await replaceMarkdownMemoryDocument({
      ...session,
      markdown: rev1,
      expectedMarkdown: beforeUndo,
      expectedPersisted: true,
      revisionReason: "undo",
      beforeEffect: async () => {},
    });
    expect(undone.success).toBe(false);
    const afterBlockedUndo = (await reload()).markdown;
    expect(afterBlockedUndo).toBe(beforeUndo);
    expect(afterBlockedUndo.toLowerCase()).not.toContain("racing sim 2");
    expect(afterBlockedUndo).toContain("Started a pottery class");
  });

  it("rejects Undo of a shortened forgotten item before writing so the shortened item stays intact", async () => {
    const { undoMemorySave } = await import("@/lib/agent/memory-save-receipt");
    await append(["Plays chess weekly", "Likes tea"]);
    const original = (await reload()).markdown;
    const shortened = original.replace("- Plays chess weekly", "- Plays chess");
    expect((await replaceMarkdownMemoryDocument({
      ...session,
      markdown: shortened,
      expectedMarkdown: original,
      expectedPersisted: true,
      forget: true,
      beforeEffect: async () => {},
    })).success).toBe(true);
    const beforeUndo = (await reload()).markdown;
    expect(beforeUndo).toContain("- Plays chess\n");
    expect(beforeUndo).not.toContain("Plays chess weekly");

    // Undo proposes restoring original ("Plays chess weekly") while replacing shortened ("Plays chess").
    // Pre-write deletion-fence rejection must return false AND preserve "- Plays chess" intact!
    const undone = await undoMemorySave({
      ...session,
      previousMarkdown: original,
      markdown: beforeUndo,
      isCurrent: () => true,
    });
    expect(undone).toBe(false);
    const afterUndo = (await reload()).markdown;
    expect(afterUndo).toBe(beforeUndo);
    expect(afterUndo).toContain("- Plays chess\n");
    expect(afterUndo).not.toContain("Plays chess weekly");
  });

  it("pairs pageSensitivity atomically with text on loadAgentPkmContext and keeps post-overflow revisions", async () => {
    await append(["Likes tea"]);
    const base = (await reload()).markdown;
    const withClinic = `${base.trimEnd()}\n\n<!-- PAGE: clinic | folder: health -->\n# Clinic\n\n- Routine checkup\n`;
    expect((await replaceMarkdownMemoryDocument({
      ...session,
      markdown: withClinic,
      expectedMarkdown: base,
      expectedPersisted: true,
      beforeEffect: async () => {},
    })).success).toBe(true);
    const ctx = await loadAgentPkmContext({ ...session, markdownOnly: true, requireDecrypted: true });
    expect(ctx.pageSensitivity?.clinic).toBe("private");

    // Simulate a prior overflow (forgotten_overflow=true, already dropped old revisions once),
    // then verify a later normal save KEEPS its new revision in _revisions.
    const currentV3 = readMemoryV3(store.data?._memory_v3)!;
    store.data = {
      ...store.data,
      _memory_v3: { ...currentV3, forgotten_overflow: true },
    };
    const beforeNext = (await reload()).markdown;
    expect((await replaceMarkdownMemoryDocument({
      ...session,
      markdown: beforeNext.replace("- Likes tea", "- Likes oolong tea"),
      expectedMarkdown: beforeNext,
      expectedPersisted: true,
      beforeEffect: async () => {},
    })).success).toBe(true);
    const revsAfter = await loadMemoryV2Revisions(session);
    expect(revsAfter.length).toBeGreaterThan(0);
    expect(revsAfter[0]!.markdown).toContain("- Likes tea");

    // Codex #2: force-refreshing a new revision WITHOUT a sensitivity slot binds explicit {} (never carries forward stale "standard").
    const { prepareNativeTurnMemoryContext } = await import("@/lib/services/agent-chat-client");
    const docWithStdRoadmap = `${base.trimEnd()}\n\n<!-- PAGE: roadmap | folder: projects -->\n# Roadmap\n\n- Old roadmap item\n`;
    store.data = {
      ...paged(docWithStdRoadmap),
      _memory_sensitivity: { schema_version: "one.memory.sensitivity.v1", pages: { roadmap: "standard" } },
    };
    const stdCtx = await loadAgentPkmContext({ ...session, markdownOnly: true, requireDecrypted: true, forceRefresh: true });
    expect(stdCtx.pageSensitivity?.roadmap).toBe("standard");

    const refreshedNoSlot = docWithStdRoadmap.replace("Old roadmap item", "NEWCANARY secret update");
    store.data = paged(refreshedNoSlot); // NO _memory_sensitivity slot on the refreshed revision!
    const refreshedCtx = await loadAgentPkmContext({ ...session, markdownOnly: true, requireDecrypted: true, forceRefresh: true });
    expect(refreshedCtx.pageSensitivity).toEqual({});
    const legacyPacket = await prepareNativeTurnMemoryContext({
      rawPkmContext: refreshedCtx.text,
      pkmMemoryEnd: Array.from(refreshedCtx.text).length,
      pkmPageSensitivity: refreshedCtx.pageSensitivity,
      sendSingleMemory: true,
      agentSupportsMemoryBoundary: false,
    });
    expect(legacyPacket.mergedNativePkmContext ?? "").not.toContain("NEWCANARY");

    // Codex #4: capped 4,000-tombstone index drops revisions ONLY ONCE on overflow transition; subsequent
    // ordinary corrections retain newer scrubbed revisions, and an explicit owner re-add survives Restore.
    const { memoryClaimId, reconcileMemoryV3WithScrub } = await import("@/lib/pkm/memory-v3");
    const readdedFact = "Plays vintage pinball on Fridays";
    const forgottenFact = "Collected vintage stamps";
    const readdedId = await memoryClaimId(readdedFact);
    const fake4000 = Array.from({ length: 4_000 }, (_, i) => `wcl_${i.toString(16).padStart(16, "0")}`);
    const seedDoc = spliceMemoryV2Page(emptyMemoryV2(), "memory", `# memory.md\n\n## Facts\n- Likes tea\n- ${readdedFact}\n- ${forgottenFact}\n`);
    const afterForgetBoth = seedDoc.replace(`- ${readdedFact}\n`, "").replace(`- ${forgottenFact}\n`, "");
    const firstOverflow = await reconcileMemoryV3WithScrub({
      previous: { schema_version: "one.memory.wiki.v3", claims: {}, sources: {}, tombstones: fake4000, forgotten: fake4000 },
      previousMarkdown: seedDoc,
      markdown: afterForgetBoth,
      source: "owner",
      forget: true,
    });
    expect(firstOverflow.justOverflowed).toBe(true);
    expect(firstOverflow.index.forgotten_overflow).toBe(true);

    // Next ordinary correction (evicts 1 more tombstone on already-capped index) MUST have justOverflowed=false!
    const correctedDoc = afterForgetBoth.replace("- Likes tea", "- Likes green tea");
    const secondCorrection = await reconcileMemoryV3WithScrub({
      previous: firstOverflow.index,
      previousMarkdown: afterForgetBoth,
      markdown: correctedDoc,
      source: "owner",
    });
    expect(secondCorrection.justOverflowed).toBe(false);

    // Persist overflowed index + bloom containing readdedId, then verify correction keeps revision history
    // AND explicit owner re-add of an overflowed fact survives a subsequent Restore!
    const bloomContainingReadded = (await reconcileMemoryV3WithScrub({
      previous: { schema_version: "one.memory.wiki.v3", claims: {}, sources: {}, tombstones: [...fake4000, readdedId], forgotten: [...fake4000, readdedId] },
      previousMarkdown: afterForgetBoth,
      markdown: afterForgetBoth,
      source: "owner",
    })).index.overflow_bloom;
    store.data = {
      ...paged(afterForgetBoth),
      _memory_v3: {
        ...firstOverflow.index,
        tombstones: fake4000,
        forgotten: fake4000,
        overflow_bloom: bloomContainingReadded,
      },
    };
    const loadedOverflow = (await reload()).markdown;
    // Ordinary correction retains newer revision (not wiped by second justOverflowed!).
    expect((await replaceMarkdownMemoryDocument({
      ...session, markdown: loadedOverflow.replace("- Likes tea", "- Likes green tea"),
      expectedMarkdown: loadedOverflow, expectedPersisted: true, beforeEffect: async () => {},
    })).success).toBe(true);
    expect((await loadMemoryV2Revisions(session)).length).toBeGreaterThan(0);

    // Explicit owner re-add of readdedFact -> later edit -> Restore preserves readdedFact (not stripped by persistent Bloom!).
    const afterCorr = (await reload()).markdown;
    const withReadded = afterCorr.replace("- Likes green tea", `- Likes green tea\n- ${readdedFact}`);
    expect((await replaceMarkdownMemoryDocument({
      ...session, markdown: withReadded, expectedMarkdown: afterCorr, expectedPersisted: true, beforeEffect: async () => {},
    })).success).toBe(true);
    const savedWithReadded = (await reload()).markdown;
    const laterEdit = savedWithReadded.replace("- Likes green tea", "- Likes jasmine tea");
    expect((await replaceMarkdownMemoryDocument({
      ...session, markdown: laterEdit, expectedMarkdown: savedWithReadded, expectedPersisted: true, beforeEffect: async () => {},
    })).success).toBe(true);
    const restoredWithReadded = await replaceMarkdownMemoryDocument({
      ...session,
      markdown: savedWithReadded,
      expectedMarkdown: (await reload()).markdown,
      expectedPersisted: true,
      revisionReason: "restore",
      beforeEffect: async () => {},
    });
    expect(restoredWithReadded.success).toBe(true);
    expect(restoredWithReadded.markdown).toContain(readdedFact);
  });

  it("scrubs forgotten standalone prose lines across revisions and resolves an older revision uniquely on restore", async () => {
    const { restoreMemoryRevision } = await import("@/lib/pkm/memory-pages");
    await append(["Likes tea"]);
    const baseDoc = (await reload()).markdown;
    const withProse = `${baseDoc.trimEnd()}\n\n<!-- PAGE: garden | folder: projects -->\n# Garden\n\nPlant tomatoes in March.\n`;
    expect((await replaceMarkdownMemoryDocument({
      ...session, markdown: withProse, expectedMarkdown: baseDoc, expectedPersisted: true, beforeEffect: async () => {},
    })).success).toBe(true);
    const v1 = (await reload()).markdown;
    const v2Doc = v1.replace("Likes tea", "Likes jasmine tea");
    expect((await replaceMarkdownMemoryDocument({
      ...session, markdown: v2Doc, expectedMarkdown: v1, expectedPersisted: true, beforeEffect: async () => {},
    })).success).toBe(true);
    const v2 = (await reload()).markdown;
    // Forget the standalone prose line (no bullet marker!).
    const withoutProse = v2.replace("Plant tomatoes in March.\n", "");
    expect((await replaceMarkdownMemoryDocument({
      ...session, markdown: withoutProse, expectedMarkdown: v2, expectedPersisted: true, forget: true, beforeEffect: async () => {},
    })).success).toBe(true);
    const revs = await loadMemoryV2Revisions(session);
    expect(revs.length).toBeGreaterThanOrEqual(2);
    for (const rev of revs) {
      expect(rev.markdown).not.toContain("Plant tomatoes in March.");
    }
    // Selecting the OLDER revision (index 1, not newest index 0!) restores that exact older version (with prose still scrubbed).
    const olderRev = revs[1]!;
    const restored = await restoreMemoryRevision({ ...session, revision: { ...olderRev, markdown: withProse } });
    expect(restored.success).toBe(true);
    const afterRestore = (await reload()).markdown;
    expect(afterRestore).not.toContain("Plant tomatoes in March.");
    // Missing/unknown revision is refused rather than trusting stale UI bytes.
    const missing = await restoreMemoryRevision({
      ...session,
      revision: { markdown: withProse, saved_at: "1999-01-01T00:00:00.000Z", reason: "stale" },
    });
    expect(missing.success).toBe(false);
  });

  it("preserves exact persisted bytes (CRLF and trailing spaces on final untouched page), preserves wpg_ ID private labels, and blocks reimport on overflow", async () => {
    const { memoryPageId, mergeOlderNotes, reconcileMemorySensitivityWithIds } = await import("@/lib/pkm/memory-v3");
    await append(["Likes tea"]);
    const baseDoc = (await reload()).markdown;
    const crlfWithTrailingSpaces =
      "<!-- PAGE: memory -->\r\n# memory.md\r\n\r\n## Facts\r\n- Likes tea\r\n\r\n" +
      "<!-- PAGE: identity -->\r\n# identity.md\r\n\r\n" +
      "<!-- PAGE: soul -->\r\n# soul.md\r\n\r\n" +
      "<!-- PAGE: style -->\r\n# style.md\r\n\r\n- Keep short   \r\n";
    expect((await replaceMarkdownMemoryDocument({
      ...session, markdown: crlfWithTrailingSpaces, expectedMarkdown: baseDoc, expectedPersisted: true, beforeEffect: async () => {},
    })).success).toBe(true);
    const persistedReload = (await reload()).markdown;
    expect(persistedReload).toBe(crlfWithTrailingSpaces);

    // wpg_ ID-keyed private label on a 'projects' page survives saving another page.
    const projId = await memoryPageId("secret-proj");
    const docWithProj = `${baseDoc.trimEnd()}\n\n<!-- PAGE: secret-proj | folder: projects -->\n# Secret proj\n- Confidential milestone\n`;
    const reconciledSens = await reconcileMemorySensitivityWithIds({
      previous: { schema_version: "one.memory.sensitivity.v1", pages: { [projId]: "private" } },
      markdown: docWithProj,
    });
    expect(reconciledSens.pages["secret-proj"]).toBe("private");

    // Once forgotten_overflow is set (>4,000 removals), mergeOlderNotes refuses reimporting older notes,
    // overflow_bloom blocks automatic chat re-adds of the 4,001st forgotten fact, and new saves still keep new revisions.
    const { memoryClaimId, reconcileMemoryV3WithScrub } = await import("@/lib/pkm/memory-v3");
    const fact4001 = "Plays vintage pinball on Fridays";
    const id4001 = await memoryClaimId(fact4001);
    const fake4000 = Array.from({ length: 4_000 }, (_, i) => `wcl_${i.toString(16).padStart(16, "0")}`);
    const docWith4001 = baseDoc.replace("- Likes tea", `- Likes tea\n- ${fact4001}`);
    const overflowRec = await reconcileMemoryV3WithScrub({
      previous: { schema_version: "one.memory.wiki.v3", claims: {}, sources: {}, tombstones: fake4000, forgotten: fake4000 },
      previousMarkdown: docWith4001,
      markdown: baseDoc,
      source: "owner",
      forget: true,
    });
    expect(overflowRec.justOverflowed).toBe(true);
    expect(overflowRec.index.forgotten_overflow).toBe(true);
    expect(overflowRec.index.overflow_bloom).toBeDefined();
    expect(overflowRec.index.tombstones).toHaveLength(4_000);
    // Automatic chat trying to re-add an overflowed forgotten fact (the 4,001st) is blocked by overflow_bloom!
    const oldestEvicted = fake4000[fake4000.length - 1]!;
    expect(overflowRec.index.tombstones.includes(oldestEvicted)).toBe(false);
    const docWithFeedAndTrailing =
      "<!-- PAGE: memory -->\r\n# memory.md\r\n\r\n## Facts\r\n- Likes tea\r\n- Plays chess\r\n\r\n" +
      "<!-- PAGE: identity -->\r\n# identity.md\r\n\r\n" +
      "<!-- PAGE: soul -->\r\n# soul.md\r\n\r\n" +
      "<!-- PAGE: feed | folder: preferences -->\r\n# Feed\r\n- Plays chess\r\n\r\n" +
      "<!-- PAGE: style -->\r\n# style.md\r\n\r\n- Keep short   \r\n";
    expect((await replaceMarkdownMemoryDocument({
      ...session, markdown: docWithFeedAndTrailing, expectedMarkdown: (await reload()).markdown, expectedPersisted: true, beforeEffect: async () => {},
    })).success).toBe(true);
    const curFeedDoc = (await reload()).markdown;
    const forgotChess = curFeedDoc.replace("- Plays chess\r\n", "");
    expect((await replaceMarkdownMemoryDocument({
      ...session, markdown: forgotChess, expectedMarkdown: curFeedDoc, expectedPersisted: true, forget: true, beforeEffect: async () => {},
    })).success).toBe(true);
    const afterFeedScrub = (await reload()).markdown;
    // Feed was scrubbed of Plays chess, while untouched final style page kept exact trailing spaces + CRLF!
    expect(afterFeedScrub).not.toContain("Plays chess");
    expect(afterFeedScrub.endsWith("<!-- PAGE: style -->\r\n# style.md\r\n\r\n- Keep short   \r\n")).toBe(true);

    // Subsequent save after overflow has justOverflowed=false so new revisions are kept.
    const nextRec = await reconcileMemoryV3WithScrub({
      previous: overflowRec.index,
      previousMarkdown: baseDoc,
      markdown: baseDoc.replace("- Likes tea", "- Likes tea\n- Drinks matcha"),
      source: "owner",
    });
    expect(nextRec.justOverflowed).toBe(false);
    // Re-adding an overflowed fact via automatic chat fails with MEMORY_REMOVED_FACT.
    const bloomIndex = {
      ...overflowRec.index,
      tombstones: fake4000, // simulate id4001 pushed past the 4,000 list cap into overflow_bloom!
      forgotten: fake4000,
      overflow_bloom: (await reconcileMemoryV3WithScrub({
        previous: { schema_version: "one.memory.wiki.v3", claims: {}, sources: {}, tombstones: [...fake4000, id4001], forgotten: [...fake4000, id4001] },
        previousMarkdown: baseDoc,
        markdown: baseDoc,
        source: "owner",
      })).index.overflow_bloom,
    };
    await expect(reconcileMemoryV3WithScrub({
      previous: bloomIndex,
      previousMarkdown: baseDoc,
      markdown: docWith4001,
      source: "chat",
    })).rejects.toThrow("MEMORY_REMOVED_FACT");

    const merged = await mergeOlderNotes({
      current: baseDoc,
      older: [{ target: "wiki", title: "Old", folder: "notes", text: "- Forgotten item 4001" }],
      deletedFactLabels: [],
      index: { schema_version: "one.memory.wiki.v3", claims: {}, sources: {}, tombstones: [], forgotten_overflow: true },
      revisions: [],
    });
    expect(merged.added).toEqual([]);
    expect(merged.markdown).toBe(baseDoc);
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
