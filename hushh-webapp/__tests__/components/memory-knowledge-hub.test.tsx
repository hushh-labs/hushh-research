import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryKnowledgeHub } from "@/components/profile/memory-knowledge-hub";
import { clearMarkdownMemory } from "@/lib/pkm/markdown-memory";
import { MEMORY_V2_SLOT } from "@/lib/pkm/memory-slot";
import { emptyMemoryV2, spliceMemoryV2Page } from "@/lib/pkm/memory-v2";

vi.mock("@/components/secrets/secrets-list-group", () => ({ SecretsListGroup: () => <div>Secrets</div> }));

const hosting = vi.hoisted(() => ({ format: "v1" as "v1" | "v2" }));
vi.mock("@/lib/pkm/memory-format", () => ({
  resolveMemoryFormat: async () => hosting.format,
  peekMemoryFormat: () => null,
  noteStoredMemoryV2: vi.fn(),
}));

const readDomain = vi.hoisted(() => vi.fn());
vi.mock("@/lib/pkm/pkm-domain-resource", () => ({
  PkmDomainResourceService: { getStaleFirst: readDomain },
}));

const wikiOverviewMock = vi.fn();
const peekCoreFileMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/pkm/agent-core-markdown-files", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/pkm/agent-core-markdown-files")>();
  return { ...actual, peekCoreAgentMarkdownFile: (...args: Parameters<typeof actual.peekCoreAgentMarkdownFile>) => peekCoreFileMock(...args) };
});
const replaceMarkdownMock = vi.fn();

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ userId: "usr_hub_1" }),
}));

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({
    vaultKey: "a".repeat(64),
    vaultOwnerToken: "tok_hub_1",
    isVaultUnlocked: true,
  }),
}));

vi.mock("@/lib/files/use-files-connection", () => ({
  useFilesConnection: () => ({ hosting: "shared", connectionError: "" }),
}));

vi.mock("@/lib/files/service", () => ({
  FilesService: {
    wikiOverview: (...args: unknown[]) => wikiOverviewMock(...args),
    wikiMigrateCohort: vi.fn(),
  },
}));

vi.mock("@/components/files/personal-wiki-panel", () => ({
  PersonalWikiPanel: () => <div data-testid="mock-personal-wiki-panel">Wiki workspace</div>,
}));

vi.mock("@/components/profile/communication-preferences-section", () => ({
  useCommunicationPreferencesEditor: () => ({
    userId: "usr_hub_1",
    unlocked: true,
    ready: true,
    loading: false,
    draft: {
      preferred_name: "Kushal",
      tone: "direct",
      length: "short",
      avoid_em_dashes: true,
    },
    dirty: false,
    saving: false,
    unavailable: false,
    suggested: false,
    error: null,
    draftRevision: 1,
    changeDraft: vi.fn(),
    changeField: vi.fn(),
    save: vi.fn(),
  }),
}));

vi.mock("@/components/profile/native-writing-style-editor", () => ({
  NativeWritingStyleEditor: () => <div data-testid="mock-writing-style-editor">Style editor</div>,
}));

vi.mock("@/lib/pkm/markdown-memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/pkm/markdown-memory")>();
  return {
    ...actual,
    replaceMarkdownMemoryDocument: (...args: unknown[]) => replaceMarkdownMock(...args),
  };
});

describe("MemoryKnowledgeHub", () => {
  afterEach(() => {
    clearMarkdownMemory("usr_hub_1");
    readDomain.mockReset();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    wikiOverviewMock.mockResolvedValue({
      captureOptIn: true,
      migrationState: "wiki_primary_with_v1_rollback",
      migrationRevision: 2,
      pages: [
        { pageId: "wpg_1111222233334444", title: "Company Naming", folder: "topics", tldr: "Hussh", revision: 1, updatedAt: 1 },
        { pageId: "wpg_5555666677778888", title: "Travel", folder: "topics", tldr: "SFO", revision: 1, updatedAt: 1 },
      ],
      candidateReceipts: [],
    });
    hosting.format = "v1";
    replaceMarkdownMock.mockResolvedValue({ success: true, markdown: "# memory.md\n" });
    peekCoreFileMock.mockReturnValue(null);
  });

  it("never says nothing is saved when core files hold memory", async () => {
    wikiOverviewMock.mockResolvedValue({
      captureOptIn: true, migrationState: "wiki_primary_with_v1_rollback", migrationRevision: 2,
      pages: [], candidateReceipts: [],
    });
    peekCoreFileMock.mockImplementation((_userId: string, docId: string) =>
      docId === "memory.md"
        ? { id: docId, markdown: "# memory.md\n- Favorite color: maroon\n", storedMarkdown: "", persisted: true, isDefaultTemplate: false, updatedAt: "2026-12-15T00:00:00Z" }
        : null,
    );
    render(<MemoryKnowledgeHub onNavigate={vi.fn()} />);
    await waitFor(() => expect(wikiOverviewMock).toHaveBeenCalled());
    const row = screen.getByTestId("memory-open-personal-wiki");
    await waitFor(() => expect(row).toHaveTextContent("1 core file"));
    expect(row).not.toHaveTextContent(/No saved pages/i);
  });

  it("renders streamlined Wiki and Core files (memory.md, identity.md, soul.md) and routes straight to /one/files", async () => {
    const navigateSpy = vi.fn();
    render(<MemoryKnowledgeHub onNavigate={navigateSpy} />);

    // Obsolete Live memory subtitle and modal controls are retired
    expect(
      screen.queryByText("Updates while the app is open and unlocked."),
    ).toBeNull();
    expect(screen.queryByText(/Live memory/i)).toBeNull();

    // Personal wiki & Core files rows are present and route straight into /one/files
    await waitFor(() =>
      expect(screen.getByTestId("memory-open-personal-wiki")).toHaveTextContent(
        "2 pages",
      ),
    );
    expect(screen.getByTestId("memory-open-core-memory")).toHaveTextContent(
      "memory.md",
    );
    expect(screen.getByTestId("memory-open-core-identity")).toHaveTextContent(
      "identity.md",
    );
    expect(screen.getByTestId("memory-open-core-soul")).toHaveTextContent(
      "soul.md",
    );

    fireEvent.click(screen.getByRole("button", { name: "Open Personal wiki in Files" }));
    expect(navigateSpy).toHaveBeenCalledWith("/one/files?folder=personal-wiki");

    fireEvent.click(screen.getByRole("button", { name: "Open memory.md in Files" }));
    expect(navigateSpy).toHaveBeenCalledWith(
      "/one/files?folder=personal-wiki&doc=memory.md",
    );

    fireEvent.click(screen.getByRole("button", { name: "Open identity.md in Files" }));
    expect(navigateSpy).toHaveBeenCalledWith(
      "/one/files?folder=personal-wiki&doc=identity.md",
    );

    fireEvent.click(screen.getByRole("button", { name: "Open soul.md in Files" }));
    expect(navigateSpy).toHaveBeenCalledWith(
      "/one/files?folder=personal-wiki&doc=soul.md",
    );
  });

  it("counts the pages of the one memory.md for Hussh Shared and lists style.md", async () => {
    hosting.format = "v2";
    const markdown = spliceMemoryV2Page(emptyMemoryV2(), "career", "# Career\n\n- Builds AI tools");
    // Let the real loader publish its snapshot to the same store the hub observes.
    readDomain.mockResolvedValueOnce({ data: { [MEMORY_V2_SLOT]: { markdown } } });
    render(<MemoryKnowledgeHub onNavigate={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId("memory-open-personal-wiki")).toHaveTextContent("5 pages"));
    expect(screen.getByTestId("memory-open-core-style")).toBeInTheDocument();
    expect(wikiOverviewMock).not.toHaveBeenCalled();
    expect(readDomain).toHaveBeenCalledWith(expect.objectContaining({ userId: "usr_hub_1", domain: "one_memory" }));
  });

  it("keeps style.md for Private Pod", async () => {
    render(<MemoryKnowledgeHub onNavigate={vi.fn()} />);
    expect(await screen.findByTestId("memory-open-core-style")).toBeInTheDocument();
  });
});
