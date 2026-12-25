// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Domain = Record<string, unknown>;
const store = vi.hoisted(() => ({ domains: {} as Record<string, Record<string, unknown>>, format: "v2" as "v1" | "v2", writes: [] as string[] }));
vi.mock("@/lib/pkm/memory-format", () => ({ resolveMemoryFormat: async () => store.format, noteStoredMemoryV2: vi.fn(), peekMemoryFormat: () => store.format }));
vi.mock("@/lib/services/pod-memory-document-sync", () => ({ syncMemoryDocumentToPod: vi.fn(async () => true) }));
vi.mock("@/lib/services/personal-knowledge-model-service", () => ({ PersonalKnowledgeModelService: {
  lookupMutationCommits: vi.fn().mockResolvedValue([{ exists: false, dataVersion: null }]) } }));
vi.mock("@/lib/services/secure-resource-cache-service", () => ({ SecureResourceCacheService: {
  writeRequired: vi.fn(async () => undefined), invalidateResourceRequired: vi.fn(async () => undefined),
  invalidateResource: vi.fn(async () => undefined), listResourceKeys: vi.fn(async () => []), readRequired: vi.fn() } }));
vi.mock("@/lib/services/secure-durable-resource-service", () => ({
  SecureDurableResourceService: { version: vi.fn(async () => ({ generation: 0, revision: 0 })) },
  subscribeDurableOwnerReset: () => () => {},
}));
vi.mock("@/lib/agent/agent-pkm-memory", () => ({ clearAgentPkmContext: vi.fn() }));
vi.mock("@/lib/pkm/pkm-domain-resource", () => ({ PkmDomainResourceService: {
  getStaleFirst: vi.fn(async ({ domain }) => (store.domains[domain] ? { data: structuredClone(store.domains[domain]) } : null)) } }));
vi.mock("@/lib/services/pkm-write-coordinator", () => {
  const save = vi.fn(async (params) => {
    const plan = await params.build({ currentDomainData: structuredClone(store.domains[params.domain] ?? {}) });
    store.domains[params.domain] = structuredClone(plan.domainData);
    store.writes.push(params.domain);
    return { success: true, updatedAt: "2026-12-25T00:00:00Z", dataVersion: store.writes.length };
  });
  return { PkmWriteCoordinator: { savePreparedDomain: save, saveMergedDomain: save } };
});

import { saveChatOnboardingPreferences } from "@/lib/agent/chat-onboarding/chat-onboarding-preferences";
import type { OwnerStyleSettings } from "@/lib/agent/owner-style-settings";
import { saveOwnerStyleSettings } from "@/lib/agent/owner-style-settings-writer";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { clearCoreAgentMarkdownCache, loadCoreAgentMarkdownFile, saveCoreAgentMarkdownFile } from "@/lib/pkm/agent-core-markdown-files";
import { clearMarkdownMemory, loadMarkdownMemory, loadMemoryV2Revisions, replaceMarkdownMemoryDocument } from "@/lib/pkm/markdown-memory";
import { emptyMemoryV2, readMemoryV2Page, spliceMemoryV2Page } from "@/lib/pkm/memory-v2";
import { styleFileWithSettings } from "@/lib/pkm/style-file-projection";

const session = { userId: "owner", vaultKey: "key", vaultOwnerToken: "token" };
const stored = () => (store.domains.one_memory?._memory_v2 as { markdown: string }).markdown;
const page = (slug: string) => readMemoryV2Page(stored(), slug)!;
const settings = () => store.domains.identity?.communication_preferences as Domain;
const settled = async () => { for (let i = 0; i < 40; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); };
const edit = async (docId: "style.md" | "soul.md", markdown: string) => {
  const doc = await loadCoreAgentMarkdownFile({ ...session, docId, forceRefresh: true });
  const result = await saveCoreAgentMarkdownFile({ ...session, docId, markdown, expectedStoredMarkdown: doc.storedMarkdown,
    expectedPersisted: doc.persisted, beforeEffect: async () => undefined });
  await settled();
  return result;
};
const saveSettings = async (next: OwnerStyleSettings) => { expect(await saveOwnerStyleSettings({ ...session, settings: next })).toBe(true); await settled(); };

beforeEach(() => {
  publishValidatedAuthSessionOwner("owner");
  store.format = "v2"; store.writes = [];
  const markdown = spliceMemoryV2Page(emptyMemoryV2(), "memory", "# memory.md\n\n- Likes tea", { owner: false });
  store.domains = { one_memory: { markdown: "", _memory_v2: { markdown } } };
});
afterEach(() => { clearMarkdownMemory(); clearCoreAgentMarkdownCache(); publishValidatedAuthSessionOwner(null); });

describe("style.md and Settings stay the same", () => {
  it("writes a Settings change into style.md, keeps hand-written lines and never loops", async () => {
    await edit("style.md", "# Style\n\n- Tone: Warm\n- Standing note: Use my dog's name in examples\n\n## Notes\n- No emoji");
    expect(settings()).toMatchObject({ tone: "warm", owner_style_note: "Use my dog's name in examples" });
    expect(page("style").owner).toBe(true);
    store.writes = [];
    await saveSettings({ tone: "direct", length: "short", avoid_em_dashes: true, owner_style_note: "Use my dog's name in examples" });
    expect(store.writes).toEqual(["identity", "one_memory"]);
    for (const line of ["- Tone: Direct", "- Response length: Short", "- Avoid em dashes: Yes", "- Standing note: Use my dog's name in examples", "- No emoji"])
      expect(page("style").body).toContain(line);
    expect(page("style").body).not.toContain("Warm");
    expect(page("style").owner).toBe(true);
    expect(page("memory").body).toContain("- Likes tea");
    // Saving the same settings again changes nothing in the file.
    store.writes = [];
    await saveSettings({ tone: "direct", length: "short", avoid_em_dashes: true, owner_style_note: "Use my dog's name in examples" });
    expect(store.writes).toEqual(["identity"]);
  });

  it("writes a style.md change into Settings once, and a soul.md one into both", async () => {
    await edit("style.md", "# Style\n\n- Tone: Formal\n- Language: Hindi\n- Avoid em dashes: No");
    expect(settings()).toMatchObject({ tone: "formal", language: "hi", avoid_em_dashes: false });
    expect(store.writes).toEqual(["one_memory", "identity"]);
    await edit("soul.md", "# Soul\n\n- Tone: Casual");
    expect(settings()).toMatchObject({ tone: "casual", language: "hi" });
    expect(page("style").body).toContain("- Tone: Casual");
  });

  it("keeps a note written by hand when chat onboarding picks its own", async () => {
    store.domains.one_memory = { markdown: "", _memory_v2: { markdown:
      spliceMemoryV2Page(emptyMemoryV2(), "style", "# Style\n\n- Standing note: Always give me the source", {}) } };
    expect(await saveChatOnboardingPreferences({ ...session, tone: "short_direct" })).toBe(true);
    await settled();
    expect(page("style").body).toContain("- Standing note: Always give me the source");
    expect(page("style").body).toContain("- Tone: Direct");
    expect(page("style").body.match(/Standing note/g)).toHaveLength(1);
  });

  it("opens an unwritten style.md on the current Settings, and saves it without a conflict", async () => {
    store.domains.identity = { communication_preferences: { tone: "formal", language: "hi" } };
    const doc = await loadCoreAgentMarkdownFile({ ...session, docId: "style.md" });
    expect(doc.isDefaultTemplate).toBe(true);
    expect(doc.markdown).toContain("- Tone: Formal");
    expect(doc.markdown).toContain("- Language: Hindi");
    expect(await edit("style.md", `${doc.markdown}- No emoji`)).toMatchObject({ success: true });
    expect(page("style").body).toContain("- No emoji");
    expect(settings()).toMatchObject({ tone: "formal", language: "hi" });
  });

  it("writes the last of two quick saves", async () => {
    await Promise.all([saveOwnerStyleSettings({ ...session, settings: { tone: "warm" } }), saveOwnerStyleSettings({ ...session, settings: { tone: "executive" } })]);
    await settled();
    expect(page("style").body).toContain("- Tone: Executive");
  });

  it("updates the classic style.md field and leaves an empty one to its template", async () => {
    store.format = "v1";
    store.domains.one_memory = { markdown: "# memory.md\n\n- Likes tea\n" };
    await saveSettings({ tone: "direct" });
    expect(store.domains.one_memory).not.toHaveProperty("style_markdown");
    store.domains.one_memory = { markdown: "- Likes tea\n", style_markdown: "# Style\n\n- Tone: Direct\n- No emoji\n" };
    clearMarkdownMemory();
    await saveSettings({ tone: "formal" });
    expect(store.domains.one_memory).toMatchObject({ markdown: "- Likes tea\n", style_markdown: "# Style\n\n- Tone: Formal\n- No emoji\n" });
  });

  it("drops the line of a setting that was cleared, but not a note Settings never held", () => {
    const body = "# Style\n\n- Tone: Warm\n- Standing note: Mine";
    expect(styleFileWithSettings(body, {}, { tone: "warm" })).toBe("# Style\n\n- Standing note: Mine");
    expect(styleFileWithSettings(body, {}, { owner_style_note: "Mine" })).toBe("# Style");
    expect(styleFileWithSettings(body, { owner_style_note: "New" }, { owner_style_note: "Mine" })).toContain("- Standing note: New");
  });
});

describe("an owner whose memory was saved without style.md", () => {
  const older = "<!-- PAGE: memory -->\n# memory.md\n\n- Likes tea\n\n<!-- PAGE: identity -->\n# identity.md\n\n<!-- PAGE: soul -->\n# soul.md\n\n## Voice & Style\n\n- Tone: Direct\n";

  it("gets the earlier style back, saves right after reading without a conflict, and can undo", async () => {
    store.domains.one_memory = { markdown: "", style_markdown: "# Style\n\n- Tone: Warm\n- No emoji\n", _memory_v2: { markdown: older } };
    clearMarkdownMemory();
    const memory = (await loadMarkdownMemory(session))!;
    expect(readMemoryV2Page(memory.markdown, "style")!.body).toBe("# Style\n\n- Tone: Direct\n- No emoji");
    const saved = await replaceMarkdownMemoryDocument({ ...session, markdown: memory.markdown.replace("Likes tea", "Likes coffee"),
      expectedMarkdown: memory.markdown, expectedPersisted: memory.persisted, beforeEffect: async () => undefined });
    expect(saved).toMatchObject({ success: true });
    const [first] = await loadMemoryV2Revisions(session);
    expect(first).toMatchObject({ reason: "style_page", markdown: older });
    // The classic text is never deleted or rewritten.
    expect(store.domains.one_memory!.style_markdown).toBe("# Style\n\n- Tone: Warm\n- No emoji\n");
  });
});
