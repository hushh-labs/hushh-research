import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  MEMORY_FOLDER_TREE,
  MemoryFilesHome,
  memoryFileEntries,
  rememberMemoryMoreView,
} from "@/components/profile/memory-files-home";
import { unwindBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import type { MemoryV2Page } from "@/lib/pkm/memory-v2";

const push = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace: vi.fn(), back: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/one/pkm",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({ vaultKey: "vault-key", vaultOwnerToken: "vault-owner-token" }),
}));

const memoryState = vi.hoisted(() => ({
  format: "v2" as "v1" | "v2" | null,
  pages: [] as MemoryV2Page[],
  loading: false,
  failed: false,
}));
vi.mock("@/lib/pkm/use-memory-format", () => ({ useMemoryFormat: () => memoryState.format }));
vi.mock("@/lib/pkm/use-memory-pages", () => ({
  useMemoryPages: () => ({ pages: memoryState.pages, loading: memoryState.loading, failed: memoryState.failed, retry: vi.fn() }),
}));

vi.mock("@/components/secrets/secrets-list-group", () => ({
  SecretsListGroup: () => <div data-testid="mock-secrets-list">Secrets list</div>,
}));

function page(slug: string, folder: MemoryV2Page["folder"], body: string, updated = "2026-12-22"): MemoryV2Page {
  return { slug, folder, updated, owner: false, title: slug, body } as MemoryV2Page;
}

const PAGES: MemoryV2Page[] = [
  page("memory", null, "# memory\n\n- Lives in Mumbai."),
  page("identity", null, "# identity\n\n- Name: Akshat"),
  page("soul", null, "# soul\n\n- Be brief."),
  page("career", "career", "# Career\n\n- Engineer at Hussh."),
];
const CORE = ["memory.md", "identity.md", "soul.md"] as const;

let ownerSeq = 0;
function renderHome() {
  ownerSeq += 1;
  const ownerId = `owner-${ownerSeq}`;
  render(<MemoryFilesHome ownerId={ownerId} more={<div data-testid="more-content">Wiki, categories, earnings</div>} />);
  return ownerId;
}

function openFolder(name: string) {
  fireEvent.click(within(screen.getByTestId(`memory-entry-folder-${name}`)).getByRole("button"));
}

function topBarBack() {
  let handled = false;
  act(() => {
    handled = unwindBackLayer(ROUTES.PKM);
  });
  return handled;
}

beforeEach(() => {
  memoryState.format = "v2";
  memoryState.pages = PAGES;
  memoryState.loading = false;
  memoryState.failed = false;
  push.mockReset();
});

afterEach(() => cleanup());

describe("memoryFileEntries", () => {
  it("lists every top-level folder, with memory described as what One remembers", () => {
    const entries = memoryFileEntries([], PAGES, CORE);
    expect(entries.map((entry) => entry.name)).toEqual(MEMORY_FOLDER_TREE.map((node) => node.name));
    expect(entries.every((entry) => entry.kind === "folder")).toBe(true);
    expect(entries.find((entry) => entry.name === "memory")?.detail).toBe("Folder · What One remembers");
  });

  it("shows the real memory files and page folders inside memory", () => {
    const entries = memoryFileEntries(["memory"], PAGES, CORE);
    expect(entries.map((entry) => `${entry.kind}:${entry.name}`)).toEqual([
      "folder:career", "file:memory.md", "file:identity.md", "file:soul.md",
    ]);
    expect(entries[1]!.detail).toMatch(/^Markdown · \d+ B · Updated /);
    expect(memoryFileEntries(["memory", "career"], PAGES, CORE)).toEqual([
      expect.objectContaining({ kind: "file", name: "career.md", doc: "career.md" }),
    ]);
  });

  it("keeps the other folders as an empty structure", () => {
    expect(memoryFileEntries(["people"], PAGES, CORE).map((entry) => entry.name)).toEqual(["family", "friends", "work"]);
    expect(memoryFileEntries(["people", "family"], PAGES, CORE)).toEqual([]);
    expect(memoryFileEntries(["unknown"], PAGES, CORE)).toEqual([]);
    expect(memoryFileEntries(["memory", "career", "deeper"], PAGES, CORE)).toEqual([]);
  });

  it("still lists the core files before memory has loaded", () => {
    expect(memoryFileEntries(["memory"], [], CORE).map((entry) => `${entry.name}:${entry.detail}`)).toEqual([
      "memory.md:Markdown", "identity.md:Markdown", "soul.md:Markdown",
    ]);
  });
});

describe("MemoryFilesHome", () => {
  it("opens on Files and switches to Vault & Secrets", () => {
    renderHome();
    expect(screen.getByRole("radio", { name: "Files" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByTestId("memory-files-tab")).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "Vault & Secrets" }));
    expect(screen.getByTestId("mock-secrets-list")).toBeTruthy();
    expect(screen.queryByTestId("memory-files-tab")).toBeNull();
  });

  it("walks into folders, shows an empty state, and steps back with the app's back button", () => {
    renderHome();
    openFolder("people");
    expect(screen.getByRole("navigation", { name: "Folder path" }).textContent).toContain("people");
    openFolder("family");
    expect(screen.getByTestId("memory-folder-empty").textContent).toContain("Nothing here yet");
    expect(topBarBack()).toBe(true);
    expect(screen.getByTestId("memory-entry-folder-friends")).toBeTruthy();
    fireEvent.click(screen.getByTestId("memory-files-back"));
    expect(screen.getByTestId("memory-entry-folder-agents")).toBeTruthy();
    // At the top level the back button belongs to the route again.
    expect(topBarBack()).toBe(false);
  });

  it("opens memory files in the existing Personal wiki viewer", () => {
    renderHome();
    openFolder("memory");
    fireEvent.click(within(screen.getByTestId("memory-entry-file-memory.md")).getByRole("button"));
    expect(push).toHaveBeenCalledWith(`${ROUTES.ONE_FILES}?folder=personal-wiki&doc=memory.md`);
    openFolder("career");
    fireEvent.click(within(screen.getByTestId("memory-entry-file-career.md")).getByRole("button"));
    expect(push).toHaveBeenLastCalledWith(`${ROUTES.ONE_FILES}?folder=personal-wiki&doc=career.md`);
  });

  it("shows loading and retry states for the memory folder only", () => {
    memoryState.loading = true;
    renderHome();
    expect(screen.getByTestId("memory-entry-folder-memory")).toBeTruthy();
    openFolder("memory");
    expect(screen.getByText("Opening your memory…")).toBeTruthy();
    cleanup();
    memoryState.loading = false;
    memoryState.failed = true;
    renderHome();
    openFolder("memory");
    expect(screen.getByText("Your memory couldn’t be opened.")).toBeTruthy();
  });

  it("lists classic core files for owners without the single memory file", () => {
    memoryState.format = "v1";
    memoryState.pages = [];
    renderHome();
    openFolder("memory");
    expect(screen.getByTestId("memory-entry-file-style.md")).toBeTruthy();
    expect(screen.getByTestId("memory-entry-file-memory.md")).toBeTruthy();
  });

  it("offers only More in the options menu, and Back leaves More", async () => {
    renderHome();
    fireEvent.keyDown(screen.getByRole("button", { name: "Memory options" }), { key: "Enter" });
    await screen.findByRole("menuitem", { name: "More" });
    const items = screen.getAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual(["More"]);
    fireEvent.click(items[0]!);
    expect(screen.getByTestId("more-content")).toBeTruthy();
    expect(screen.queryByTestId("memory-files-tab")).toBeNull();
    expect(topBarBack()).toBe(true);
    expect(screen.getByTestId("memory-files-tab")).toBeTruthy();
  });

  it("returns to More after a category was opened from it", () => {
    ownerSeq += 1;
    const ownerId = `owner-${ownerSeq}`;
    rememberMemoryMoreView(ownerId);
    render(<MemoryFilesHome ownerId={ownerId} more={<div data-testid="more-content" />} />);
    expect(screen.getByTestId("more-content")).toBeTruthy();
  });

  it("remembers the open folder when the owner comes back", () => {
    const ownerId = renderHome();
    openFolder("memory");
    cleanup();
    render(<MemoryFilesHome ownerId={ownerId} more={<div />} />);
    expect(screen.getByTestId("memory-entry-file-soul.md")).toBeTruthy();
  });
});
