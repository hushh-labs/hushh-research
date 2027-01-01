import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  markdown: "",
  pages: [] as Array<{
    pageId: string; title: string; folder: string; tldr: string; body: string; revision: number; statusAsOf: string;
    claims: Array<{ claimId: string; statement: string; status: string; observedAt: string; origins: string[] }>;
  }>,
  forgotten: new Set<string>(),
}));
const mocks = vi.hoisted(() => ({ rewrite: vi.fn(), chatReplace: vi.fn(), ownerReplace: vi.fn(), style: vi.fn(async () => undefined) }));

vi.mock("@/lib/pkm/memory-format", () => ({ resolveMemoryFormat: async () => (store.markdown.includes("<!-- PAGE:") ? "v2" : "v1") }));
vi.mock("@/lib/pkm/agent-core-markdown-files", () => ({ clearCoreAgentMarkdownCache: vi.fn(), syncStyleFromMemoryV2: mocks.style }));
vi.mock("@/lib/agent/agent-pkm-memory", () => ({ clearAgentPkmContext: vi.fn() }));
vi.mock("@/lib/agent/chat-memory-rewrite", () => ({ rewriteChatMemory: mocks.rewrite }));
vi.mock("@/lib/pkm/markdown-memory", () => ({
  loadMarkdownMemory: vi.fn(async () => ({ markdown: store.markdown, persisted: true })),
  replaceChatMarkdownMemory: mocks.chatReplace,
  replaceMarkdownMemoryDocument: mocks.ownerReplace,
}));
vi.mock("@/lib/files/files-cache", () => ({
  peekFilesWikiPageCache: () => null,
  hydrateFilesWikiPageFromEncryptedCache: async () => null,
}));
// Follows the sandbox rules: compiling only tracks new facts (page text is left
// alone) and never tracks a forgotten one again.
vi.mock("@/lib/files/service", () => {
  const page = (id: string) => store.pages.find((item) => item.pageId === id)!;
  const claim = (statement: string) => ({
    claimId: `c:${statement}`, statement, status: "active", observedAt: "2026-12-18", origins: [],
  });
  return {
    FilesService: {
      wikiOverview: vi.fn(async () => ({ pages: store.pages.map(({ pageId, revision }) => ({ pageId, revision })) })),
      wikiPage: vi.fn(async (id: string) => structuredClone(page(id))),
      wikiForgetClaim: vi.fn(async (input: { pageId: string; claimId: string; replacementStatement?: string }) => {
        const target = page(input.pageId);
        const old = target.claims.find((item) => item.claimId === input.claimId)!;
        old.status = "retracted";
        store.forgotten.add(old.statement.toLowerCase());
        target.body = target.body.split("\n").filter((line) => !line.toLowerCase().includes(old.statement.toLowerCase())).join("\n");
        if (input.replacementStatement) {
          target.claims.push(claim(input.replacementStatement));
          target.body += `\n- ${input.replacementStatement}`;
        }
        target.revision += 1;
      }),
      wikiMigrateCohort: vi.fn(async () => {
        let title = "Facts";
        for (const line of store.markdown.split("\n")) {
          if (line.startsWith("## ")) title = line.slice(3);
          if (!line.startsWith("- ")) continue;
          const text = line.slice(2);
          if (store.forgotten.has(text.toLowerCase())) continue;
          const target = store.pages.find((item) => item.title === title);
          if (!target) {
            store.pages.push({ pageId: `p:${title}`, title, folder: "topics", tldr: text, body: `- ${text}`, revision: 1, statusAsOf: "", claims: [claim(text)] });
          } else if (!target.claims.some((item) => item.statement === text)) {
            target.claims.push(claim(text));
            target.revision += 1;
          }
        }
      }),
      wikiSavePage: vi.fn(async (input: { pageId: string; expectedRevision: number; tldr: string; body: string }) => {
        const target = page(input.pageId);
        if (target.revision !== input.expectedRevision) throw new Error("409");
        Object.assign(target, { tldr: input.tldr, body: input.body, revision: target.revision + 1 });
      }),
    },
  };
});

import { FilesService } from "@/lib/files/service";
import { emptyMemoryV2, readMemoryV2Page, spliceMemoryV2Page } from "@/lib/pkm/memory-v2";
import { applyMemoryEditToWiki, diffMemoryMarkdown, patchMemoryMarkdown, proposeMemoryEdit, saveMemoryEdit } from "../memory-edit";

const session = { userId: "owner", vaultKey: "key", vaultOwnerToken: "token" };
const page = (title: string, facts: string[]) => ({
  pageId: `p:${title}`, title, folder: "topics", tldr: facts[0] ?? "", body: facts.map((fact) => `- ${fact}`).join("\n"),
  revision: 1, statusAsOf: "",
  claims: facts.map((statement) => ({ claimId: `c:${statement}`, statement, status: "active", observedAt: "", origins: [] })),
});
const edit = async (request: string, rewrite: (markdown: string) => string) => {
  mocks.rewrite.mockImplementationOnce(async (_session, input) => ({ markdown: rewrite(input.currentMarkdown) }));
  const { changes } = await proposeMemoryEdit({ session, request });
  return changes;
};
const visible = () => store.pages.map((item) => `${item.tldr}\n${item.body}`).join("\n");
const tracked = () => store.pages.flatMap((item) => item.claims.filter((c) => c.status === "active").map((c) => c.statement));

beforeEach(() => {
  vi.clearAllMocks();
  store.markdown = "# Memory\n\n## Facts\n- Lives in Delhi\n- Works at Hushh\n\n## Food\n- Likes tea\n";
  store.pages = [page("Facts", ["Lives in Delhi", "Works at Hushh"]), page("Food", ["Likes tea"]), page("Old chats", ["Owned a red scooter"])];
  store.forgotten = new Set();
  const replace = async (input: { markdown: string; expectedMarkdown: string }) => {
    if (input.expectedMarkdown !== store.markdown) return { success: false, conflict: true };
    store.markdown = input.markdown;
    return { success: true };
  };
  mocks.chatReplace.mockImplementation(replace);
  mocks.ownerReplace.mockImplementation(replace);
});

describe("memory edits", () => {
  it("proposes without saving anything", async () => {
    const before = structuredClone(store);
    expect(await edit("forget delhi", (text) => text.replace("- Lives in Delhi\n", ""))).toEqual([
      { kind: "remove", before: "Lives in Delhi" },
    ]);
    expect(store).toEqual(before);
    expect(mocks.ownerReplace).not.toHaveBeenCalled();
  });

  it("adds a fact to memory.md and makes it readable on its wiki page", async () => {
    const changes = await edit("I like coffee", (text) => text.replace("- Likes tea", "- Likes tea\n- Likes filter coffee"));
    expect(changes).toEqual([{ kind: "add", text: "Likes filter coffee", section: "Food" }]);
    await saveMemoryEdit(session, changes);
    await expect(applyMemoryEditToWiki(session, changes)).resolves.toEqual({ uncheckedFiles: 0, unlisted: [] });
    expect(store.markdown).toContain("- Likes tea\n- Likes filter coffee");
    expect(visible()).toContain("- Likes filter coffee");
    // An addition must not withdraw chat messages still waiting to be summarized.
    expect(mocks.ownerReplace).not.toHaveBeenCalled();
  });

  it("corrects a fact everywhere", async () => {
    const changes = await edit("I moved to Pune", (text) => text.replace("Lives in Delhi", "Lives in Pune"));
    expect(changes).toEqual([{ kind: "change", before: "Lives in Delhi", text: "Lives in Pune", section: "Facts" }]);
    await saveMemoryEdit(session, changes);
    await applyMemoryEditToWiki(session, changes);
    expect(store.markdown).not.toContain("Delhi");
    expect(visible()).not.toContain("Delhi");
    expect(tracked()).not.toContain("Lives in Delhi");
    expect(tracked().filter((fact) => fact === "Lives in Pune")).toHaveLength(1);
    expect(visible().match(/- Lives in Pune/g)).toHaveLength(1);
  });

  it("removes a fact that only a wiki file holds, leaving memory.md untouched", async () => {
    const before = store.markdown;
    const changes = await edit("forget my scooter", (text) => text.replace("- Owned a red scooter\n", ""));
    expect(changes).toEqual([{ kind: "remove", before: "Owned a red scooter" }]);
    await saveMemoryEdit(session, changes);
    await applyMemoryEditToWiki(session, changes);
    expect(store.markdown).toBe(before);
    expect(visible()).not.toContain("scooter");
    expect(tracked()).not.toContain("Owned a red scooter");
  });

  it("removes a line the owner typed into a page, which has no tracked fact", async () => {
    store.pages[1]!.body += "\n- Allergic to nuts";
    const changes = await edit("forget the nut allergy", (text) => text.replace("- Allergic to nuts\n", ""));
    await applyMemoryEditToWiki(session, changes);
    expect(FilesService.wikiForgetClaim).not.toHaveBeenCalled();
    expect(visible()).not.toContain("nuts");
    expect(visible()).toContain("Likes tea");
  });

  it("lists a fact again when the owner asks for it back after removing it", async () => {
    const removal = [{ kind: "remove", before: "Likes tea" }] as const;
    await saveMemoryEdit(session, removal);
    await applyMemoryEditToWiki(session, removal);
    expect(visible()).not.toContain("tea");
    const again = [{ kind: "add", text: "Likes tea", section: "Food" }] as const;
    await saveMemoryEdit(session, again);
    await expect(applyMemoryEditToWiki(session, again)).resolves.toMatchObject({ unlisted: [] });
    expect(store.markdown).toContain("- Likes tea");
    expect(visible()).toContain("- Likes tea");
  });

  it("can repeat the wiki step after a failure without doubling anything", async () => {
    const changes = await edit("I moved to Pune", (text) => text.replace("Lives in Delhi", "Lives in Pune"));
    await saveMemoryEdit(session, changes);
    vi.mocked(FilesService.wikiMigrateCohort).mockRejectedValueOnce(new Error("503"));
    await expect(applyMemoryEditToWiki(session, changes)).rejects.toThrow("503");
    await applyMemoryEditToWiki(session, changes);
    await applyMemoryEditToWiki(session, changes);
    expect(visible().match(/- Lives in Pune/g)).toHaveLength(1);
  });

  it("keeps a fact chat saved meanwhile", async () => {
    const changes = await edit("forget delhi", (text) => text.replace("- Lives in Delhi\n", ""));
    store.markdown = store.markdown.replace("- Likes tea", "- Likes tea\n- Plays chess");
    await saveMemoryEdit(session, changes);
    expect(store.markdown).toContain("Plays chess");
    expect(store.markdown).not.toContain("Delhi");
  });

  it("stops before saving when the vault is locked", async () => {
    await expect(saveMemoryEdit({ ...session, isCurrent: () => false }, [{ kind: "remove", before: "Likes tea" }]))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(store.markdown).toContain("Likes tea");
  });
});

describe("change list", () => {
  it("ignores punctuation and word order, but not a changed number", () => {
    expect(diffMemoryMarkdown("- Likes tea and milk.", "* likes milk and tea")).toEqual([]);
    expect(diffMemoryMarkdown("- Budget is 500 rupees", "- Budget is 600 rupees")).toHaveLength(1);
  });
  it("never hides a meaning change behind a small word", () => {
    expect(diffMemoryMarkdown("- Allowed to eat nuts", "- Not allowed to eat nuts")).toHaveLength(1);
  });
  it("drops a heading only when its last fact goes", () => {
    const markdown = "## Food\n- Likes tea\n\n## Work\n- Engineer\n";
    expect(patchMemoryMarkdown(markdown, [{ kind: "remove", before: "Likes tea" }])).toBe("## Work\n- Engineer\n");
    expect(patchMemoryMarkdown("", [{ kind: "add", text: "Likes tea", section: "Food" }])).toBe("## Food\n- Likes tea\n");
  });
});

describe("memory edits on the one paged memory.md", () => {
  const career = "# Career\n\n## Work\n- Works at Acme";
  const propose = async (request: string, rewrite: (markdown: string) => string, ownerRequests: unknown[] = []) => {
    mocks.rewrite.mockImplementationOnce(async (_session, input) => ({ markdown: rewrite(input.currentMarkdown), ownerRequests }));
    return proposeMemoryEdit({ session, request });
  };
  const body = (slug: string) => readMemoryV2Page(store.markdown, slug)?.body ?? null;

  beforeEach(() => {
    store.markdown = spliceMemoryV2Page(
      spliceMemoryV2Page(emptyMemoryV2(), "identity", "# identity.md\n\n## Owner Profile\n- Preferred name: Asha", { owner: false }),
      "career", career, { folder: "career", owner: false });
  });

  it("asks for the paged edit and never touches the wiki", async () => {
    const { changes } = await propose("I now work at Hussh", (text) => text.replace("Works at Acme", "Works at Hussh"));
    expect(mocks.rewrite.mock.lastCall![1]).toMatchObject({ format: "v2", mode: "edit", currentMarkdown: store.markdown });
    expect(changes).toEqual([{ kind: "change", before: "Works at Acme", text: "Works at Hussh", section: "Work" }]);
    await expect(saveMemoryEdit(session, changes)).resolves.toEqual({ wiki: false });
    expect(body("career")).toBe("# Career\n\n## Work\n- Works at Hussh");
    expect(FilesService.wikiOverview).not.toHaveBeenCalled();
    expect(mocks.ownerReplace).toHaveBeenCalledOnce();
  });

  it("adds a fact to the page it belongs on, making the page when it is new", async () => {
    const { changes } = await propose("I run daily", (text) =>
      `${text}\n<!-- PAGE: health | folder: health -->\n# Health\n\n- Runs daily\n`.replace("- Works at Acme", "- Works at Acme\n- Leads design"));
    expect(changes).toEqual([
      { kind: "add", text: "Leads design", section: "Work", page: { slug: "career", title: "Career", folder: "career" } },
      { kind: "add", text: "Runs daily", section: "", page: { slug: "health", title: "Health", folder: "health" } },
    ]);
    await saveMemoryEdit(session, changes);
    expect(body("career")).toBe(`${career}\n- Leads design`);
    expect(readMemoryV2Page(store.markdown, "health")).toMatchObject({ folder: "health", body: "# Health\n- Runs daily" });
    // An addition must not withdraw chat messages still waiting to be read.
    expect(mocks.ownerReplace).not.toHaveBeenCalled();
  });

  it("drops a page left empty but always keeps the core pages", async () => {
    await saveMemoryEdit(session, [{ kind: "remove", before: "Works at Acme" }, { kind: "remove", before: "Preferred name: Asha" }]);
    expect(body("career")).toBeNull();
    expect(body("identity")).toBe("# identity.md");
    expect(store.markdown.match(/<!-- PAGE:/g)).toHaveLength(4);
  });

  it("puts back a page the model lost without being asked", async () => {
    const { changes, keptPages } = await propose("I like tea", (text) => text.replace(/<!-- PAGE: career[\s\S]*$/, ""));
    expect(changes).toEqual([]);
    expect(keptPages).toEqual(["career"]);
  });

  it("refuses an answer that is not a memory file", async () => {
    await expect(propose("tidy up", () => "Sure, done!")).rejects.toThrow("so nothing changed");
  });

  it("applies a new preferred name to chat as well", async () => {
    await saveMemoryEdit(session, [{ kind: "change", before: "Preferred name: Asha", text: "Preferred name: Ash", section: "Owner Profile" }]);
    expect(mocks.style).toHaveBeenCalledWith(expect.objectContaining({ changedPages: ["identity"] }));
  });

  it("says an empty memory is already empty instead of refusing a request to forget everything", async () => {
    store.markdown = emptyMemoryV2();
    mocks.rewrite.mockClear();
    const proposal = await proposeMemoryEdit({ session, request: "Bro delete all my memory that you have saved." });
    expect(proposal).toMatchObject({ changes: [], alreadyEmpty: true });
    expect(mocks.rewrite).not.toHaveBeenCalled();
  });

  it("treats an empty rewrite of an empty memory as no change", async () => {
    store.markdown = emptyMemoryV2();
    await expect(propose("tidy things up", () => "")).resolves.toMatchObject({ changes: [], alreadyEmpty: true });
  });

  it("still refuses an empty rewrite when the memory holds facts", async () => {
    await expect(propose("tidy things up", () => "")).rejects.toThrow("so nothing changed");
  });

  it("surfaces Pending conflicts on MemoryEditProposal when an unconfirmed replacement is proposed", async () => {
    store.markdown = `${emptyMemoryV2()}\n<!-- PAGE: about | folder: notes | updated: 2026-12-31 -->\n# About\n\n- Owns a Honda\n- Speaks Hindi\n`;
    mocks.rewrite.mockResolvedValueOnce({
      markdown: store.markdown.replace("Owns a Honda", "Has no car"),
      ownerRequests: [{ page: "about", action: "correct", quote: "I sold my car", targets: ["Owns a Honda"] }],
    });
    const proposal = await proposeMemoryEdit({ session, request: "I sold my car" });
    expect(proposal.changes).toEqual([]);
    expect(proposal.pendingConflicts).toHaveLength(1);
    expect(proposal.pendingConflicts![0]!.ownerUserId).toBe(session.userId);
    expect(proposal.pendingConflicts![0]!.question).toContain("Owns a Honda");
  });

  it("binds resolveMemoryEditConflict to exact page slug and s1 statement revision (never mutating sibling pages or succeeding on no-op)", async () => {
    const { resolveMemoryEditConflict } = await import("../memory-edit");
    const { statementRevisionHash } = await import("@/lib/pkm/memory-v2");
    const aboutRev = statementRevisionHash("about", "- Is 30 years old");
    const conflict = {
      id: "about:age:1",
      ownerUserId: session.userId,
      page: "about",
      existing: "- Is 30 years old",
      proposed: "- Is 31 years old",
      baseRevisionHash: aboutRev,
      baseUpdated: "2026-12-31",
      question: 'Replace "Is 30 years old" with "Is 31 years old" on About?',
    };
    // Target on `about` changed to 32 while `sibling` still holds 30 -> MUST NOT touch sibling!
    store.markdown = [
      emptyMemoryV2(),
      "<!-- PAGE: about | folder: notes | updated: 2026-12-31 -->\n# About\n\n- Is 32 years old\n",
      "<!-- PAGE: sibling | folder: notes | updated: 2026-12-31 -->\n# Sibling\n\n- Is 30 years old\n",
    ].join("\n");
    const stale = await resolveMemoryEditConflict(session, conflict);
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.reason).toBe("stale_revision");
      expect(stale.refreshed?.existing).toBe("- Is 32 years old");
    }
    expect(body("sibling")).toContain("Is 30 years old");
    expect(body("sibling")).not.toContain("Is 31 years old");
    expect(mocks.ownerReplace).not.toHaveBeenCalled();

    // Target gone completely -> refuses cleanly (never returns false success on no-op).
    store.markdown = [
      emptyMemoryV2(),
      "<!-- PAGE: about | folder: notes | updated: 2026-12-31 -->\n# About\n\n- Speaks Hindi\n",
    ].join("\n");
    const missing = await resolveMemoryEditConflict(session, conflict);
    expect(missing).toEqual({ ok: false, reason: "stale_revision", refreshed: null });
    expect(mocks.ownerReplace).not.toHaveBeenCalled();

    // Exact statement hash replace on `Uses C` beside `Uses C++` updates ONLY `Uses C` and preserves `Uses C++`.
    store.markdown = [
      emptyMemoryV2(),
      "<!-- PAGE: about | folder: notes | updated: 2026-12-31 -->\n# About\n\n- Uses C\n- Uses C++\n- Speaks Hindi\n",
    ].join("\n");
    const cConflict = {
      id: "about:c:1",
      ownerUserId: session.userId,
      page: "about",
      existing: "- Uses C",
      proposed: "- Uses Rust",
      baseRevisionHash: statementRevisionHash("about", "- Uses C"),
      baseUpdated: "2026-12-31",
      question: 'Replace "Uses C" with "Uses Rust" on About?',
    };
    const exactRes = await resolveMemoryEditConflict(session, cConflict);
    expect(exactRes).toEqual({ ok: true });
    expect(body("about").split("\n")).toContain("- Uses Rust");
    expect(body("about").split("\n")).toContain("- Uses C++");
    expect(body("about").split("\n")).not.toContain("- Uses C");
  });
});
