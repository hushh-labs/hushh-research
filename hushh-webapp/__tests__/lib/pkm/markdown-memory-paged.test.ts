// @vitest-environment jsdom
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ data: null as Record<string, unknown> | null, format: "v2" as "v1" | "v2" }));
vi.mock("@/lib/pkm/memory-format", () => ({ resolveMemoryFormat: async () => store.format }));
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
  peekMarkdownMemory, replaceMarkdownMemoryDocument, stageMarkdownMemoryFacts,
} from "@/lib/pkm/markdown-memory";
import { emptyMemoryV2, parseMemoryV2, readMemoryV2Page, spliceMemoryV2Page } from "@/lib/pkm/memory-v2";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";

const session = { userId: "owner", vaultKey: "key", vaultOwnerToken: "token" };
const confirmation = { confirmedByUser: true as const, surface: "chat" as const, source: "agent_chat_owner_request" };
const append = (facts: Parameters<typeof appendMarkdownMemoryFacts>[0]["facts"]) =>
  appendMarkdownMemoryFacts({ ...session, facts, confirmation });
const reload = async () => { clearMarkdownMemory(); return (await loadMarkdownMemory(session))!; };
const page = (slug: string) => readMemoryV2Page(String(store.data?.markdown), slug)?.body ?? "";

beforeEach(() => { store.data = null; store.format = "v2"; publishValidatedAuthSessionOwner("owner"); });
afterEach(() => { clearMarkdownMemory(); publishValidatedAuthSessionOwner(null); });

describe("Hussh Shared paged memory store", () => {
  it("puts each kind of fact on the right page and never past a page marker", async () => {
    await append(["Likes tea", { text: "Prefers short replies", section: "Preferences" },
      { text: "Call the bank on Monday", section: "Commitments" }, "Legal name: Asha Rao"]);
    expect(page("memory")).toMatch(/## Facts\n\n- Likes tea/);
    expect(page("memory")).toMatch(/## Commitments\n\n- Call the bank on Monday/);
    expect(page("identity")).toMatch(/^# identity\.md\n\n## Owner Profile\n\n- Legal name: Asha Rao/);
    expect(page("identity")).not.toContain("bank");
  });

  it("uses the memory page even when its Facts heading is gone", async () => {
    store.data = { markdown: spliceMemoryV2Page(spliceMemoryV2Page(emptyMemoryV2(), "memory", "# memory.md\n\n- Old"), "career", "# Career") };
    await append(["Likes tea"]);
    expect(page("memory")).toContain("- Likes tea");
    expect(page("career")).toBe("# Career");
  });

  it("updates a profile detail in place instead of leaving two values", async () => {
    await append(["Legal name: Asha"]);
    await append(["Legal name: Asha Rao"]);
    expect(String(store.data?.markdown).match(/Legal name/g)).toHaveLength(1);
    expect(page("identity")).toContain("- Legal name: Asha Rao");
  });

  it("corrects a fact on the page it already lives on", async () => {
    store.data = { markdown: spliceMemoryV2Page(emptyMemoryV2(), "career", "# Career\n\n- Works at Acme\n- Likes design") };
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
    await append(["New fact"]);
    expect(String(store.data.markdown)).toContain("New fact");
    expect(JSON.stringify([store.data.markdown, store.data._source_summaries])).not.toContain("Old");
    expect((await reload()).markdown).toContain("New fact");
  });

  it("repairs a lost marker, or all of them, instead of resetting memory", async () => {
    await append(["Likes tea"]);
    store.data!.markdown = String(store.data!.markdown).replace(/<!-- PAGE: memory.*-->\n/, "");
    expect((await reload()).markdown).toContain("- Likes tea");
    store.data!.markdown = "# memory.md\n\n- Likes tea\n";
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

  it("leaves a Private Pod owner's classic document alone", async () => {
    store.format = "v1";
    store.data = { markdown: "# memory.md\n\n## Facts\n\n- Old fact\n" };
    await append(["New fact"]);
    expect(store.data.markdown).toBe("# memory.md\n\n## Facts\n\n- Old fact\n\n- New fact\n");
    expect(store.data._memory_format).toBeUndefined();
  });
});
