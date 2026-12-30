import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const vault = vi.hoisted(() => ({
  vaultKey: "key" as string | null, vaultOwnerToken: "token" as string | null, getVaultOwnerToken: () => "token",
}));
const memory = vi.hoisted(() => ({ markdown: "", listeners: new Set<() => void>(), revisions: [] as unknown[],
  uploads: {} as Record<string, string[]> }));
const apply = vi.hoisted(() => vi.fn());
const replace = vi.hoisted(() => vi.fn());
const older = vi.hoisted(() => ({ find: vi.fn(), add: vi.fn() }));
const handoff = vi.hoisted(() => ({ request: vi.fn(() => true), push: vi.fn() }));
vi.mock("@/lib/agent/memory-edit-handoff", () => ({
  requestMemoryEdit: handoff.request, subscribeMemoryEditSaved: () => () => undefined,
}));
vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()), useRouter: () => ({ push: handoff.push, replace: vi.fn(), prefetch: vi.fn() }),
}));
vi.mock("@/lib/pkm/older-notes", () => ({ findOlderNotes: older.find, addOlderNotes: older.add }));
const download = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => true));

vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => vault }));
vi.mock("@/lib/agent/chat-memory-owner", () => ({ ownerChatMemory: () => ({ applyOwnerInstruction: apply }) }));
vi.mock("@/lib/utils/native-download", () => ({ downloadFileBlob: download }));
vi.mock("@/lib/agent/owner-style-settings-writer", () => ({ saveOwnerStyleSettings: vi.fn(async () => true) }));
vi.mock("@/lib/pkm/markdown-memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/pkm/markdown-memory")>();
  const current = () => ({ markdown: memory.markdown, persisted: true, updatedAt: "2026-12-18T00:00:00Z" });
  return {
    ...actual,
    peekMarkdownMemory: current,
    loadMarkdownMemory: async () => current(),
    subscribeMarkdownMemory: (_user: string, listener: () => void) => {
      memory.listeners.add(listener);
      return () => memory.listeners.delete(listener);
    },
    loadMemoryV2Revisions: async () => memory.revisions,
    loadMemoryUploads: async () => memory.uploads,
    replaceMarkdownMemoryDocument: replace,
  };
});

import { MemoryPagesPanel } from "@/components/files/memory-pages-panel";
import { memoryPages, memoryPageSize, searchMemoryPages } from "@/lib/pkm/memory-pages";
import { emptyMemoryV2, readMemoryV2Page, spliceMemoryV2Page } from "@/lib/pkm/memory-v2";

const now = new Date("2026-12-18T10:00:00Z");
const sample = () => {
  const career = spliceMemoryV2Page(emptyMemoryV2(), "career-goals",
    "# Career & Goals\n\n- Wants to build AI tools\n- Interviewing in Pune", { folder: "career", owner: false, now });
  return spliceMemoryV2Page(career, "health", "# Health\n\n- Runs daily in Pune", { folder: "health", owner: false, now });
};
const panel = (props = {}) => render(<MemoryPagesPanel ownerId="owner" {...props} />);
/** Opens the one menu and picks from it. */
const choose = async (name: string) => {
  fireEvent.keyDown(await screen.findByRole("button", { name: "Personal wiki options" }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitem", { name }));
};
const uploadFile = (name: string, text: string) => fireEvent.change(screen.getByLabelText("Choose a .md or .txt file to upload"), {
  target: { files: [Object.assign(new File([text], name), { text: async () => text })] },
});

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(vault, { vaultKey: "key", vaultOwnerToken: "token" });
  memory.markdown = sample();
  memory.revisions = [];
  memory.uploads = {};
  apply.mockResolvedValue({ ok: true, changedPages: ["health"], restoredPages: [] });
  replace.mockImplementation(async ({ markdown }: { markdown: string }) => {
    memory.markdown = markdown;
    memory.listeners.forEach((listener) => listener());
    return { success: true, markdown };
  });
});

describe("older notes", () => {
  const look = async () => {
    panel();
    await screen.findByTestId("memory-page-health");
    await choose("History");
    fireEvent.click(await screen.findByRole("button", { name: "Find older notes" }));
  };

  it("shows each one and adds them only after the owner agrees", async () => {
    const found = { added: ["Has two cats", "Speaks Hindi"], complete: true, message: "These are not in your memory today." };
    older.find.mockResolvedValue(found);
    older.add.mockResolvedValue({ ok: true, message: "Added 2 older notes." });
    await look();
    const dialog = await screen.findByRole("alertdialog", { name: "Add 2 older notes?" });
    expect(within(dialog).getAllByRole("listitem").map((item) => item.textContent)).toEqual(found.added);
    expect(older.add).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Add to memory" }));
    await waitFor(() => expect(screen.getByTestId("memory-notice").textContent).toContain("Added 2 older notes."));
    expect(older.add).toHaveBeenCalledWith(expect.objectContaining({ found }));
  });

  it("says so when there is nothing to add", async () => {
    older.find.mockResolvedValue({ added: [], complete: true, message: "No older notes to add." });
    await look();
    await waitFor(() => expect(screen.getByTestId("memory-notice").textContent).toContain("No older notes to add."));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

describe("memory page helpers", () => {
  it("finds partial words, with their line and page", () => {
    const pages = memoryPages(sample());
    const hits = searchMemoryPages(pages, "pune");
    expect(hits.map((hit) => [hit.page.slug, hit.matches, hit.lines[0]!.text])).toEqual([
      ["career-goals", 1, "- Interviewing in Pune"], ["health", 1, "- Runs daily in Pune"]]);
    expect(searchMemoryPages(pages, "pUN").map(hit => hit.page.slug).sort()).toEqual(["career-goals", "health", "style"]);
    const tagged = [{ ...pages[0]!, title: "Notes", body: "☕ #Cafe\u0301 in Pune" }];
    expect(searchMemoryPages(tagged, "ote AFÉ pun une")[0]?.lines).toEqual([
      { number: 1, text: "☕ #Café in Pune", ranges: [[4, 7], [11, 15]] },
    ]);
    expect(searchMemoryPages(tagged, "afé coffee")).toEqual([]);
    expect(searchMemoryPages(pages, "pune tools").map((hit) => hit.page.slug)).toEqual(["career-goals"]);
    expect(searchMemoryPages(pages, "health").map((hit) => hit.page.slug)).toEqual(["health"]);
    expect(searchMemoryPages(pages, "*(")).toEqual([]);
    expect(searchMemoryPages(pages, "  ")).toEqual([]);
  });

  it("shows sizes people understand", () => {
    expect(memoryPageSize({ body: "hello" })).toBe("5 B");
    expect(memoryPageSize({ body: "x".repeat(1536) })).toBe("1.5 KB");
  });
});

describe("MemoryPagesPanel", () => {
  it("pins core files, groups the rest in folders and shows page size", async () => {
    panel();
    const table = await screen.findByLabelText("Personal wiki files");
    const names = within(table).getAllByRole("button", { name: /^Open / }).map((row) => row.getAttribute("aria-label"));
    expect(names).toEqual(["Open memory.md", "Open identity.md", "Open soul.md", "Open style.md", "Open career-goals.md", "Open health.md"]);
    expect(within(table).getByRole("button", { name: "Career" })).toBeInTheDocument();
    expect(table).not.toHaveTextContent("career/");
    const body = readMemoryV2Page(memory.markdown, "health")!.body;
    expect(screen.getByTestId("memory-page-health")).toHaveTextContent(`${body.length} B`);
    for (const gone of [/auto-save/i, /optimize/i, /version \d/i, /^r\d/i]) expect(screen.queryByText(gone)).toBeNull();
  });

  it("hides a folder's pages, and opens a folder on its own", async () => {
    panel();
    await screen.findByTestId("memory-page-health");
    fireEvent.click(screen.getByRole("button", { name: "Collapse health folder" }));
    expect(screen.queryByTestId("memory-page-health")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Health" }));
    expect(screen.getByTestId("memory-page-health")).toBeInTheDocument();
    expect(screen.queryByTestId("memory-page-career-goals")).toBeNull();
    expect(screen.queryByTestId("wiki-core-doc-memory.md")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Up one level" }));
    expect(screen.getByTestId("memory-page-career-goals")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Expand health folder" })).toBeInTheDocument();
  });

  it("opens a long list in pages", async () => {
    for (let index = 10; index < 30; index += 1) {
      memory.markdown = spliceMemoryV2Page(memory.markdown, `note-${index}`, `# Note ${index}\n\n- Synthetic`, { folder: "notes", owner: false, now });
    }
    panel();
    await screen.findByTestId("memory-page-health");
    expect(screen.queryByTestId("memory-page-note-29")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(screen.getByTestId("memory-page-note-29")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  });

  it("shows matching lines and opens the page at that line", async () => {
    panel();
    await screen.findByTestId("memory-page-health");
    fireEvent.change(screen.getByLabelText("Search your memory"), { target: { value: "runs daily" } });
    const results = screen.getByTestId("memory-search-results");
    expect(results).toHaveTextContent("health.md");
    expect(results).not.toHaveTextContent("career-goals.md");
    const mark = within(results).getByText("daily");
    expect(mark.tagName).toBe("MARK");
    fireEvent.click(mark.closest("button")!);
    const sheet = await screen.findByTestId("files-markdown-document-sheet");
    expect(sheet.querySelector("[data-focus-line]")).toHaveTextContent("Runs daily in Pune");
  });

  it("sends Update with One to the main Chat", async () => {
    panel();
    await screen.findByTestId("memory-page-health");
    await choose("Update with One");
    expect(handoff.request).toHaveBeenCalledWith(expect.objectContaining({ returnTo: "/one/files?folder=personal-wiki" }));
    expect(handoff.push).toHaveBeenCalledWith("/");
  });

  it("uploads a .md or .txt file for One to write up and refuses anything else", async () => {
    panel();
    await screen.findByTestId("memory-page-health");
    const openPicker = vi.spyOn(screen.getByLabelText<HTMLInputElement>("Choose a .md or .txt file to upload"), "click");
    await choose("Upload");
    expect(openPicker).toHaveBeenCalledOnce();
    uploadFile("export.zip", "x");
    expect(await screen.findByRole("alert")).toHaveTextContent("Choose a .md or .txt file.");
    uploadFile("renamed.txt", "PK\0\0");
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("isn't plain text"));
    uploadFile("big.md", "x".repeat(150_001));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("The limit is 150,000 characters."));
    expect(apply).not.toHaveBeenCalled();
    for (const name of ["notes.md", "Garden.TXT"]) {
      uploadFile(name, "# Notes\n- Plays chess");
      await waitFor(() => expect(apply).toHaveBeenCalledWith({ mode: "import", text: "# Notes\n- Plays chess", fileName: name,
        signal: expect.any(AbortSignal) }));
      await waitFor(() => expect(screen.getByTestId("memory-notice")).toHaveTextContent(`One wrote up ${name} in health.md.`));
    }
    // One writes the pages; the file itself is never saved from here.
    expect(replace).not.toHaveBeenCalled();
  });

  it("shows a link as the page's name and opens that page", async () => {
    memory.markdown = spliceMemoryV2Page(memory.markdown, "career-goals", "# Career & Goals\n\n- Took time off, see [[health]] and [[old-page]]",
      { folder: "career", owner: false, now });
    panel();
    fireEvent.click(await screen.findByTestId("memory-page-career-goals"));
    const sheet = await screen.findByTestId("files-markdown-document-sheet");
    expect(sheet).toHaveTextContent("Took time off, see Health and old page");
    fireEvent.click(within(within(sheet).getByRole("navigation", { name: "Related pages" })).getByRole("button", { name: "Health" }));
    await waitFor(() => expect(screen.getByTestId("files-markdown-document-sheet")).toHaveTextContent("Runs daily in Pune"));
  });

  it("names the uploaded file a page came from", async () => {
    memory.uploads = { health: ["checkup.txt"] };
    panel();
    const row = await screen.findByTestId("memory-page-health");
    await waitFor(() => {
      fireEvent.click(row);
      expect(screen.getByTestId("files-markdown-document-sheet")).toHaveTextContent("Health · From checkup.txt");
    });
  });

  it("saves a hand edit as owner-written and removes an emptied page", async () => {
    panel();
    const edit = async (text: string) => {
      fireEvent.click(await screen.findByTestId("memory-page-health"));
      fireEvent.click(await screen.findByRole("tab", { name: "Edit" }));
      fireEvent.change(await screen.findByLabelText("health.md content"), { target: { value: text } });
      fireEvent.click(screen.getByRole("button", { name: "Save health.md" }));
    };
    await edit("# Health\n\n- Swims daily");
    await waitFor(() => expect(readMemoryV2Page(memory.markdown, "health")).toMatchObject({ owner: true, body: "# Health\n\n- Swims daily" }));
    await edit("");
    await waitFor(() => expect(readMemoryV2Page(memory.markdown, "health")).toBeNull());
    expect(readMemoryV2Page(memory.markdown, "career-goals")).not.toBeNull();
  });

  it("restores an earlier version only after confirmation and shows what changed in history", async () => {
    const earlier = emptyMemoryV2().replace("## Facts", "## Facts\n\n- Earlier fact");
    memory.revisions = [{ markdown: earlier, saved_at: "2026-12-17T10:00:00Z", reason: "owner_import" }];
    panel();
    await screen.findByTestId("memory-page-health");
    await choose("History");
    const history = await screen.findByRole("region", { name: "Version history" });
    await waitFor(() => expect(history).toHaveTextContent("Before an upload · 4 pages"));
    expect(within(history).getByTestId("memory-revision-summary")).toHaveTextContent("Wants to build AI tools");
    expect(within(history).getByTestId("memory-revision-diff")).toHaveTextContent("What changed");
    expect(within(history).getByTestId("memory-revision-diff")).toHaveTextContent("Removes: Earlier fact");
    fireEvent.click(within(history).getByRole("button", { name: /^Restore version/ }));
    expect(replace).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
    await waitFor(() => expect(replace).toHaveBeenCalledWith(expect.objectContaining({ markdown: earlier, revisionReason: "restore" })));
    expect(await screen.findByTestId("memory-notice")).toHaveTextContent("Restored the version from");
  });

  it("downloads the whole memory as one .md file", async () => {
    panel();
    await screen.findByTestId("memory-page-health");
    await choose("Download");
    await waitFor(() => expect(download).toHaveBeenCalledOnce());
    const [blob, filename] = download.mock.calls[0] as unknown as [Blob, string];
    expect(filename).toMatch(/^hushh-memory-\d{4}-\d{2}-\d{2}\.md$/);
    expect(blob.size).toBe(new TextEncoder().encode(memory.markdown).byteLength);
  });

  it("opens a linked style.md page and clears on lock", async () => {
    const consumed = vi.fn();
    const view = panel({ initialPage: "style.md", onInitialSelectionConsumed: consumed });
    expect(await screen.findByTestId("files-markdown-document-sheet")).toHaveTextContent("style.md");
    expect(consumed).toHaveBeenCalledOnce();
    Object.assign(vault, { vaultKey: null, vaultOwnerToken: null });
    view.rerender(<MemoryPagesPanel ownerId="owner" />);
    await screen.findByText("Unlock your vault to see your memory.");
    expect(screen.queryByTestId("files-markdown-document-sheet")).toBeNull();
    expect(screen.queryByTestId("memory-page-health")).toBeNull();
  });
});

describe("core files a new owner has not written", () => {
  it.each([
    ["soul", "Purpose"], ["identity", "Owner Profile"], ["memory", "Commitments"], ["style", "Styling Core"],
  ])("opens %s.md with starter text and says it is a starter", async (slug, heading) => {
    memory.markdown = emptyMemoryV2();
    panel();
    const row = await screen.findByTestId(`wiki-core-doc-${slug}.md`);
    expect(row).toHaveTextContent("Starter");
    fireEvent.click(row);
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByRole("heading", { name: heading })).toBeInTheDocument();
    expect(within(dialog).getAllByText(/Default template/).length).toBeGreaterThan(0);
    expect(replace).not.toHaveBeenCalled();
  });

  it("saves what the owner adds and never the hints", async () => {
    memory.markdown = emptyMemoryV2();
    panel();
    fireEvent.click(await screen.findByTestId("wiki-core-doc-memory.md"));
    fireEvent.click(await screen.findByRole("tab", { name: "Edit" }));
    const box = await screen.findByLabelText<HTMLTextAreaElement>("memory.md content");
    fireEvent.change(box, { target: { value: box.value.replace("## Preferences", "- Plays the cello\n\n## Preferences") } });
    fireEvent.click(screen.getByRole("button", { name: "Save memory.md" }));
    await waitFor(() => expect(replace).toHaveBeenCalledOnce());
    const saved = readMemoryV2Page(memory.markdown, "memory")!.body;
    expect(saved).toContain("- Plays the cello");
    expect(saved).not.toMatch(/^_.*_$/m);
    expect(readMemoryV2Page(memory.markdown, "soul")!.body).toBe(readMemoryV2Page(emptyMemoryV2(), "soul")!.body);
  });
});
