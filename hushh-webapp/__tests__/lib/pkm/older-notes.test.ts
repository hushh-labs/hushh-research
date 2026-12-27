import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ source: vi.fn(), replace: vi.fn(), overview: vi.fn(), pages: vi.fn() }));
vi.mock("@/lib/pkm/markdown-memory", () => ({ loadOlderNotesSource: mocks.source, replaceMarkdownMemoryDocument: mocks.replace }));
vi.mock("@/lib/files/service", () => ({ FilesService: { wikiOverview: mocks.overview } }));
vi.mock("@/lib/files/wiki/load-pages", () => ({ loadWikiPages: mocks.pages }));
vi.mock("@/lib/pkm/agent-core-markdown-files", () => ({ clearCoreAgentMarkdownCache: vi.fn(), syncStyleFromMemoryV2: vi.fn() }));
vi.mock("@/lib/agent/agent-pkm-memory", () => ({ clearAgentPkmContext: vi.fn() }));

import { addOlderNotes, findOlderNotes } from "@/lib/pkm/older-notes";
import { emptyMemoryV2 } from "@/lib/pkm/memory-v2";

const access = { userId: "owner", vaultKey: "key", vaultOwnerToken: "token" };
const claim = (statement: string, status = "active") => ({ claimId: statement, statement, status, observedAt: "", origins: [] });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.source.mockResolvedValue({ current: emptyMemoryV2(), deletedFactLabels: ["Salary"], index: null, revisions: [],
    classic: { memory: "- Has two cats\n- Salary: 90k", identity: "- Job title: Designer", soul: "" } });
  mocks.overview.mockResolvedValue({ pages: [{ pageId: "p" }] });
  mocks.pages.mockResolvedValue({ failed: 0, pages: new Map([["p", { title: "Garden", folder: "projects",
    body: "# Garden\n- Grows basil\n- Grows mint", claims: [claim("Grows basil"), claim("Grows mint", "retracted")] }]]) });
  mocks.replace.mockResolvedValue({ success: true });
});

describe("finding older notes", () => {
  it("lists facts from every older store, without what the owner removed there or here", async () => {
    const found = await findOlderNotes(access);
    expect(found.added).toEqual(["Job title: Designer", "Has two cats", "Grows basil"]);
    expect(found.complete).toBe(true);
    // Looking changes nothing.
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it("still offers the classic notes when the earlier wiki cannot be reached, and says so", async () => {
    mocks.overview.mockRejectedValue(new Error("POD_FILES_503"));
    const found = await findOlderNotes(access);
    expect(found.added).toEqual(["Job title: Designer", "Has two cats"]);
    expect(found.message).toContain("could not be fully read");
  });

  it("adds exactly what was shown, only over the memory it was worked out from", async () => {
    const found = await findOlderNotes(access);
    expect(await addOlderNotes({ ...access, found })).toEqual({ ok: true, message: "Added 3 older notes." });
    expect(mocks.replace).toHaveBeenCalledWith(expect.objectContaining({ markdown: found.markdown,
      expectedMarkdown: emptyMemoryV2(), revisionReason: "older_notes" }));
    mocks.replace.mockResolvedValue({ success: false, conflict: true });
    expect((await addOlderNotes({ ...access, found })).ok).toBe(false);
  });
});
