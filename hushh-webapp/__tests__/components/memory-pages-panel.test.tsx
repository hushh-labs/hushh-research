import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const vault = vi.hoisted(() => ({
  vaultKey: "key" as string | null, vaultOwnerToken: "token" as string | null, getVaultOwnerToken: () => "token",
}));
const memory = vi.hoisted(() => ({ markdown: "", listeners: new Set<() => void>(), revisions: [] as unknown[] }));
const apply = vi.hoisted(() => vi.fn());
const replace = vi.hoisted(() => vi.fn());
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
const importFile = (name: string, text: string) => fireEvent.change(screen.getByLabelText("Choose a .md file to import"), {
  target: { files: [Object.assign(new File([text], name), { text: async () => text })] },
});

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(vault, { vaultKey: "key", vaultOwnerToken: "token" });
  memory.markdown = sample();
  memory.revisions = [];
  apply.mockResolvedValue({ ok: true, changedPages: ["health"], restoredPages: [] });
  replace.mockImplementation(async ({ markdown }: { markdown: string }) => {
    memory.markdown = markdown;
    memory.listeners.forEach((listener) => listener());
    return { success: true, markdown };
  });
});

describe("memory page helpers", () => {
  it("finds exactly what was typed, with its line and page", () => {
    const pages = memoryPages(sample());
    const hits = searchMemoryPages(pages, "pune");
    expect(hits.map((hit) => [hit.page.slug, hit.matches, hit.lines[0]!.text])).toEqual([
      ["career-goals", 1, "- Interviewing in Pune"], ["health", 1, "- Runs daily in Pune"]]);
    expect(searchMemoryPages(pages, "build tools")).toEqual([]);
    expect(searchMemoryPages(pages, "a.c*(")).toEqual([]);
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
    expect(names).toEqual(["Open memory.md", "Open identity.md", "Open soul.md", "Open career-goals.md", "Open health.md"]);
    expect(table).toHaveTextContent("career/Career");
    const body = readMemoryV2Page(memory.markdown, "health")!.body;
    expect(screen.getByTestId("memory-page-health")).toHaveTextContent(`${body.length} B`);
    for (const gone of [/auto-save/i, /optimize/i, /style\.md/i, /version \d/i, /^r\d/i]) expect(screen.queryByText(gone)).toBeNull();
  });

  it("shows matching lines and opens the page at that line", async () => {
    panel();
    await screen.findByTestId("memory-page-health");
    fireEvent.change(screen.getByLabelText("Search your memory"), { target: { value: "runs daily" } });
    const results = screen.getByTestId("memory-search-results");
    expect(results).toHaveTextContent("health.md");
    expect(results).not.toHaveTextContent("career-goals.md");
    const mark = within(results).getByText("Runs daily");
    expect(mark.tagName).toBe("MARK");
    fireEvent.click(mark.closest("button")!);
    const sheet = await screen.findByTestId("files-markdown-document-sheet");
    expect(sheet.querySelector("[data-focus-line]")).toHaveTextContent("Runs daily in Pune");
  });

  it("sends the Edit memory box to One and reports what changed", async () => {
    panel();
    await screen.findByTestId("memory-page-health");
    fireEvent.click(screen.getByRole("button", { name: "Edit memory" }));
    fireEvent.change(screen.getByLabelText("Tell One what to add, change or forget"), { target: { value: "I swim now" } });
    fireEvent.click(screen.getByRole("button", { name: "Update memory" }));
    expect(await screen.findByTestId("memory-notice")).toHaveTextContent("Memory updated: health.md.");
    expect(apply).toHaveBeenCalledWith({ mode: "edit", text: "I swim now", signal: expect.any(AbortSignal) });
    expect(screen.queryByLabelText("Tell One what to add, change or forget")).toBeNull();
  });

  it("keeps the request and says so when nothing was changed", async () => {
    apply.mockResolvedValue({ ok: true, changedPages: [], restoredPages: ["career-goals"] });
    panel();
    await screen.findByTestId("memory-page-health");
    fireEvent.click(screen.getByRole("button", { name: "Edit memory" }));
    const box = screen.getByLabelText("Tell One what to add, change or forget");
    fireEvent.change(box, { target: { value: "tidy up" } });
    fireEvent.click(screen.getByRole("button", { name: "Update memory" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Nothing was changed. career-goals.md was left as written.");
    expect(box).toHaveValue("tidy up");
  });

  it("imports one .md file and refuses anything else", async () => {
    panel();
    await screen.findByTestId("memory-page-health");
    importFile("export.zip", "x");
    expect(await screen.findByRole("alert")).toHaveTextContent("Choose a single .md file.");
    importFile("big.md", "x".repeat(150_001));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("The limit is 150,000 characters."));
    expect(apply).not.toHaveBeenCalled();
    importFile("notes.md", "# Notes\n- Plays chess");
    await waitFor(() => expect(apply).toHaveBeenCalledWith({ mode: "import", text: "# Notes\n- Plays chess", signal: expect.any(AbortSignal) }));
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

  it("restores an earlier version only after confirmation", async () => {
    const earlier = emptyMemoryV2().replace("## Facts", "## Facts\n\n- Earlier fact");
    memory.revisions = [{ markdown: earlier, saved_at: "2026-12-17T10:00:00Z", reason: "owner_import" }];
    panel();
    await screen.findByTestId("memory-page-health");
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    const history = await screen.findByRole("region", { name: "Version history" });
    await waitFor(() => expect(history).toHaveTextContent("Before an import · 3 pages"));
    fireEvent.click(within(history).getByRole("button", { name: /^Restore version/ }));
    expect(replace).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
    await waitFor(() => expect(replace).toHaveBeenCalledWith(expect.objectContaining({ markdown: earlier, revisionReason: "restore" })));
    expect(await screen.findByTestId("memory-notice")).toHaveTextContent("Restored the version from");
  });

  it("downloads the whole memory as one .md file", async () => {
    panel();
    await screen.findByTestId("memory-page-health");
    fireEvent.click(screen.getByRole("button", { name: "Download" }));
    await waitFor(() => expect(download).toHaveBeenCalledOnce());
    const [blob, filename] = download.mock.calls[0] as unknown as [Blob, string];
    expect(filename).toMatch(/^hushh-memory-\d{4}-\d{2}-\d{2}\.md$/);
    expect(blob.size).toBe(new TextEncoder().encode(memory.markdown).byteLength);
  });

  it("opens a linked page, sends old style.md links to soul.md, and clears on lock", async () => {
    const consumed = vi.fn();
    const view = panel({ initialPage: "style.md", onInitialSelectionConsumed: consumed });
    expect(await screen.findByTestId("files-markdown-document-sheet")).toHaveTextContent("soul.md");
    expect(consumed).toHaveBeenCalledOnce();
    Object.assign(vault, { vaultKey: null, vaultOwnerToken: null });
    view.rerender(<MemoryPagesPanel ownerId="owner" />);
    await screen.findByText("Unlock your vault to see your memory.");
    expect(screen.queryByTestId("files-markdown-document-sheet")).toBeNull();
    expect(screen.queryByTestId("memory-page-health")).toBeNull();
  });
});
