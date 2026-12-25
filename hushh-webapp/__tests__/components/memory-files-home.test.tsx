import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  MEMORY_ROOT_FOLDERS,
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

const asking = vi.hoisted(() => ({ on: false, save: vi.fn() }));
vi.mock("@/lib/pkm/markdown-memory", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/pkm/markdown-memory")>(),
  asksBeforeSavingMemory: () => asking.on, setAskBeforeSavingMemory: asking.save,
}));

const secretsProps = vi.hoisted(() => ({ singleList: undefined as boolean | undefined }));
vi.mock("@/components/secrets/secrets-list-group", () => ({
  SecretsListGroup: ({ singleList }: { singleList?: boolean }) => {
    secretsProps.singleList = singleList;
    return <div data-testid="mock-secrets-list">Secrets list</div>;
  },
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
const CORE = ["memory.md", "identity.md", "soul.md", "style.md"] as const;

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
  asking.on = false;
  asking.save.mockReset();
});

afterEach(() => cleanup());

const MUSE_FOLDERS = [
  "agents", "assets", "channels", "config", "data", "docs",
  "dreams", "hooks", "memory", "subscriptions", "user", "workspace",
];

describe("memoryFileEntries", () => {
  it("opens on Muse's twelve folders, then the core files", () => {
    expect(MEMORY_ROOT_FOLDERS).toEqual(MUSE_FOLDERS);
    const entries = memoryFileEntries([], PAGES, CORE);
    expect(entries.map((entry) => `${entry.kind}:${entry.name}`)).toEqual([
      ...MUSE_FOLDERS.map((name) => `folder:${name}`),
      "file:memory.md", "file:identity.md", "file:soul.md", "file:style.md",
    ]);
    expect(entries.find((entry) => entry.name === "memory")!.detail).toBe("Folder · What One remembers");
    expect(entries.find((entry) => entry.name === "memory.md")!.detail).toMatch(/^Markdown · \d+ B · Updated /);
  });

  it("keeps the owner's page groups inside memory/", () => {
    expect(memoryFileEntries(["memory"], PAGES, CORE)).toEqual([
      expect.objectContaining({ kind: "folder", name: "career", detail: "Folder · 1 file" }),
    ]);
    expect(memoryFileEntries(["memory", "career"], PAGES, CORE)).toEqual([
      expect.objectContaining({ kind: "file", name: "career.md", doc: "career.md" }),
    ]);
  });

  it("opens every other folder empty for now", () => {
    for (const name of MUSE_FOLDERS.filter((folder) => folder !== "memory")) {
      expect(memoryFileEntries([name], PAGES, CORE)).toEqual([]);
    }
  });

  it("returns nothing for a folder that is gone or too deep", () => {
    expect(memoryFileEntries(["unknown"], PAGES, CORE)).toEqual([]);
    expect(memoryFileEntries(["memory", "gone"], PAGES, CORE)).toEqual([]);
    expect(memoryFileEntries(["memory", "career", "deeper"], PAGES, CORE)).toEqual([]);
  });

  it("still lists the folders and core files before memory has loaded", () => {
    const entries = memoryFileEntries([], [], CORE);
    expect(entries.filter((entry) => entry.kind === "folder")).toHaveLength(12);
    expect(entries.filter((entry) => entry.kind === "file").map((entry) => `${entry.name}:${entry.detail}`)).toEqual([
      "memory.md:Markdown", "identity.md:Markdown", "soul.md:Markdown", "style.md:Markdown",
    ]);
  });
});

describe("MemoryFilesHome", () => {
  it("opens on Files and switches to one Vault & Secrets list without a second tab strip", () => {
    renderHome();
    expect(screen.getByRole("tab", { name: "Files" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("memory-files-tab")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Vault & Secrets" }));
    expect(screen.getByTestId("mock-secrets-list")).toBeTruthy();
    expect(secretsProps.singleList).toBe(true);
    expect(screen.queryByTestId("memory-files-tab")).toBeNull();
    expect(screen.getByRole("tabpanel", { name: "Vault & Secrets" })).toContainElement(
      screen.getByTestId("mock-secrets-list"),
    );
    fireEvent.click(screen.getByRole("tab", { name: "Files" }));
    expect(screen.queryByTestId("mock-secrets-list")).toBeNull();
  });

  it("walks into a folder and steps back with the app's back button", () => {
    renderHome();
    openFolder("memory");
    openFolder("career");
    expect(screen.getByRole("navigation", { name: "Folder path" }).textContent).toBe("Files/memory/career");
    expect(topBarBack()).toBe(true);
    expect(screen.getByTestId("memory-entry-folder-career")).toBeTruthy();
    fireEvent.click(screen.getByTestId("memory-files-back"));
    expect(screen.getByTestId("memory-entry-file-memory.md")).toBeTruthy();
    // At the top level the back button belongs to the route again.
    expect(topBarBack()).toBe(false);
  });

  it("says an empty folder is waiting for One", () => {
    renderHome();
    openFolder("dreams");
    expect(screen.getByTestId("memory-folder-empty").textContent).toBe(
      "Nothing here yetOne adds files to this folder as it learns about you.",
    );
    expect(screen.queryByText("Opening your memory…")).toBeNull();
  });

  it("opens memory files in the existing Personal wiki viewer", () => {
    renderHome();
    fireEvent.click(within(screen.getByTestId("memory-entry-file-memory.md")).getByRole("button"));
    expect(push).toHaveBeenCalledWith(`${ROUTES.ONE_FILES}?folder=personal-wiki&doc=memory.md`);
    openFolder("memory");
    openFolder("career");
    fireEvent.click(within(screen.getByTestId("memory-entry-file-career.md")).getByRole("button"));
    expect(push).toHaveBeenLastCalledWith(`${ROUTES.ONE_FILES}?folder=personal-wiki&doc=career.md`);
  });

  it("shows the core files at once while the rest loads, and offers a retry", () => {
    memoryState.loading = true;
    memoryState.pages = [];
    renderHome();
    expect(screen.getByTestId("memory-entry-file-memory.md")).toBeTruthy();
    expect(screen.getByText("Opening your memory…")).toBeTruthy();
    expect(screen.queryByTestId("memory-folder-empty")).toBeNull();
    cleanup();
    memoryState.loading = false;
    memoryState.failed = true;
    renderHome();
    expect(screen.getByText("Your memory couldn’t be opened.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("lists the same core files for owners without the single memory file", () => {
    memoryState.format = "v1";
    memoryState.pages = [];
    renderHome();
    expect(screen.getByTestId("memory-entry-file-style.md")).toBeTruthy();
    expect(screen.getByTestId("memory-entry-file-memory.md")).toBeTruthy();
    // Their wiki pages live on their own agent, one tap away; the setting is for the paged memory only.
    openFolder("personal-wiki");
    expect(push).toHaveBeenLastCalledWith(`${ROUTES.ONE_FILES}?folder=personal-wiki`);
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("turns on asking at once, and turns it back if it was not saved", async () => {
    asking.save.mockResolvedValue(false);
    renderHome();
    const toggle = screen.getByRole("switch", { name: "Ask before saving memory" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(toggle).not.toBeDisabled();
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "false"));
    asking.save.mockImplementation(async ({ enabled }: { enabled: boolean }) => { asking.on = enabled; return true; });
    fireEvent.click(toggle);
    await waitFor(() => expect(asking.save).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: true })));
    expect(toggle).toHaveAttribute("aria-checked", "true");
  });

  it("opens Memory sharing from a named action, and Back leaves it", () => {
    renderHome();
    expect(screen.queryByRole("button", { name: "Memory options" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Memory sharing" }));
    // The action would only point at the screen already open.
    expect(screen.queryByTestId("memory-sharing-action")).toBeNull();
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
    openFolder("career");
    cleanup();
    render(<MemoryFilesHome ownerId={ownerId} more={<div />} />);
    expect(screen.getByTestId("memory-entry-file-career.md")).toBeTruthy();
  });
});
