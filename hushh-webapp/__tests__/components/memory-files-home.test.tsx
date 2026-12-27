import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  MemoryFilesHome,
  memoryFileEntries,
} from "@/components/profile/memory-files-home";
import { TopBarRouteExtensionHost } from "@/components/app-ui/top-bar-route-extension";
import { unwindBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import type { MemoryV2Page } from "@/lib/pkm/memory-v2";

const push = vi.fn();
const replace = vi.fn();
let search = "";
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace, back: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/one/pkm",
  useSearchParams: () => new URLSearchParams(search),
}));

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({ vaultKey: "vault-key", vaultOwnerToken: "vault-owner-token", getVaultOwnerToken: () => "vault-owner-token" }),
}));

const sheet = vi.hoisted(() => ({ props: null as null | { open: boolean; backRoute?: string; ownerId: string } }));
vi.mock("@/components/files/edit-memory-sheet", () => ({
  EditMemorySheet: (props: { open: boolean; backRoute?: string; ownerId: string }) => {
    sheet.props = props;
    return props.open ? <div role="dialog" aria-label="Update memory with One" /> : null;
  },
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
  render(<><TopBarRouteExtensionHost /><MemoryFilesHome ownerId={ownerId} sharing={<div data-testid="sharing-content">Wiki, categories, earnings</div>} /></>);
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
  replace.mockReset();
  search = "";
  asking.on = false;
  asking.save.mockReset();
  sheet.props = null;
});

afterEach(() => cleanup());

describe("memoryFileEntries", () => {
  it("opens on the owner's real files, then one folder per group that holds pages", () => {
    const entries = memoryFileEntries([], PAGES, CORE);
    expect(entries.map((entry) => `${entry.kind}:${entry.name}`)).toEqual([
      "file:memory.md", "file:identity.md", "file:soul.md", "file:style.md", "folder:career",
    ]);
    expect(entries[0]!.detail).toMatch(/^Markdown · \d+ B · Updated /);
    expect(entries[4]!.detail).toBe("Folder · 1 file");
    expect(memoryFileEntries(["career"], PAGES, CORE)).toEqual([
      expect.objectContaining({ kind: "file", name: "career.md", doc: "career.md" }),
    ]);
  });

  it("never lists a folder that holds nothing", () => {
    const pages = [...PAGES, page("sleep", "health", "# Sleep\n\n- Eight hours.")];
    const folders = memoryFileEntries([], pages, CORE).filter((entry) => entry.kind === "folder");
    expect(folders.map((entry) => entry.name)).toEqual(["career", "health"]);
    for (const folder of folders) expect(memoryFileEntries([folder.name], pages, CORE).length).toBeGreaterThan(0);
    expect(memoryFileEntries([], [], CORE).some((entry) => entry.kind === "folder")).toBe(false);
  });

  it("returns nothing for a folder that is gone or too deep", () => {
    expect(memoryFileEntries(["unknown"], PAGES, CORE)).toEqual([]);
    expect(memoryFileEntries(["career", "deeper"], PAGES, CORE)).toEqual([]);
  });

  it("still lists the core files before memory has loaded", () => {
    expect(memoryFileEntries([], [], CORE).map((entry) => `${entry.name}:${entry.detail}`)).toEqual([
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
    expect(screen.getAllByRole("tab")).toHaveLength(3);
    expect(screen.getAllByTestId("mock-secrets-list")).toHaveLength(1);
    expect(screen.queryByRole("tab", { name: "Logins" })).toBeNull();
    expect(screen.queryByTestId("memory-files-tab")).toBeNull();
    expect(screen.getByRole("tabpanel", { name: "Vault & Secrets" })).toContainElement(
      screen.getByTestId("mock-secrets-list"),
    );
    fireEvent.click(screen.getByRole("tab", { name: "Files" }));
    expect(screen.queryByTestId("mock-secrets-list")).toBeNull();
  });

  it("walks into a folder and steps back with the app's back button", () => {
    renderHome();
    openFolder("career");
    expect(screen.getByRole("navigation", { name: "Folder path" }).textContent).toContain("career");
    expect(topBarBack()).toBe(true);
    openFolder("career");
    fireEvent.click(screen.getByTestId("memory-files-back"));
    expect(screen.getByTestId("memory-entry-file-memory.md")).toBeTruthy();
    // At the top level the back button belongs to the route again.
    expect(topBarBack()).toBe(false);
  });

  it("says a folder is empty, and promises nothing, when its last page was removed", () => {
    const ownerId = renderHome();
    openFolder("career");
    cleanup();
    memoryState.pages = PAGES.filter((entry) => entry.folder !== "career");
    render(<MemoryFilesHome ownerId={ownerId} sharing={<div />} />);
    expect(screen.getByTestId("memory-folder-empty").textContent).toBe("This folder is empty");
  });

  it("offers the Personal wiki's Update with One chat on Files, at the top and inside folders", () => {
    const ownerId = renderHome();
    const button = screen.getByRole("button", { name: "Update with One" });
    expect(sheet.props?.open).toBe(false);
    fireEvent.click(button);
    expect(screen.getByRole("dialog", { name: "Update memory with One" })).toBeTruthy();
    expect(sheet.props).toMatchObject({ open: true, ownerId, backRoute: ROUTES.PKM });
    cleanup();
    renderHome();
    openFolder("career");
    expect(screen.getByRole("button", { name: "Update with One" })).toBeTruthy();
  });

  it("holds Update with One until memory opens, and leaves it out without the single memory file", () => {
    memoryState.loading = true;
    renderHome();
    expect(screen.getByRole("button", { name: "Update with One" })).toBeDisabled();
    cleanup();
    memoryState.loading = false;
    sheet.props = null;
    memoryState.format = "v1";
    memoryState.pages = [];
    renderHome();
    expect(screen.queryByRole("button", { name: "Update with One" })).toBeNull();
    expect(sheet.props).toBeNull();
  });

  it("opens memory files in the existing Personal wiki viewer", () => {
    renderHome();
    fireEvent.click(within(screen.getByTestId("memory-entry-file-memory.md")).getByRole("button"));
    expect(push).toHaveBeenCalledWith(`${ROUTES.ONE_FILES}?folder=personal-wiki&doc=memory.md`);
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

  it("selects Sharing in the layout before the URL update and unmounts private rows", () => {
    renderHome();
    const host = within(screen.getByTestId("top-bar-route-extension"));
    expect(host.getAllByRole("tab")).toHaveLength(3);
    expect(within(screen.getByTestId("memory-files-home")).queryByRole("tablist")).toBeNull();
    fireEvent.keyDown(host.getByRole("tab", { name: "Files" }), { key: "End" });
    expect(host.getByRole("tab", { name: "Sharing" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tabpanel", { name: "Sharing" })).toContainElement(screen.getByTestId("sharing-content"));
    expect(screen.queryByTestId("memory-files-tab")).toBeNull();
    expect(replace).toHaveBeenLastCalledWith("/one/pkm?tab=sharing", { scroll: false });
    fireEvent.click(host.getByRole("tab", { name: "Vault & Secrets" }));
    expect(screen.queryByTestId("sharing-content")).toBeNull();
    expect(replace).toHaveBeenLastCalledWith("/one/pkm?tab=vault", { scroll: false });
  });

  it.each(["tab=sharing", "detail=sharing", "panel=my-data&detail=sharing"])("opens %s directly in Sharing", (query) => {
    search = query;
    renderHome();
    expect(screen.getByTestId("sharing-content")).toBeTruthy();
    if (query.includes("detail=")) {
      expect(replace).toHaveBeenCalledWith("/one/pkm?tab=sharing", { scroll: false });
    } else {
      expect(replace).not.toHaveBeenCalled();
    }
  });

  it("tracks URL changes while mounted and defaults unknown tabs to Files", () => {
    search = "tab=vault";
    const home = () => <MemoryFilesHome ownerId="deep-link" sharing={<div />} />;
    const { rerender } = render(home());
    expect(screen.getByTestId("mock-secrets-list")).toBeTruthy();
    search = "tab=sharing";
    rerender(home());
    expect(screen.getByTestId("memory-sharing-tab")).toBeTruthy();
    expect(screen.queryByTestId("mock-secrets-list")).toBeNull();
    search = "tab=unknown";
    rerender(home());
    expect(screen.getByTestId("memory-files-tab")).toBeTruthy();
  });

  it("remembers the open folder when the owner comes back", () => {
    const ownerId = renderHome();
    openFolder("career");
    cleanup();
    render(<MemoryFilesHome ownerId={ownerId} sharing={<div />} />);
    expect(screen.getByTestId("memory-entry-file-career.md")).toBeTruthy();
  });
});
