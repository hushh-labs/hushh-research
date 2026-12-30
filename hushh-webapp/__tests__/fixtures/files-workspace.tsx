import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, vi } from "vitest";
import { publishValidatedAuthSessionOwner, publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import type { FileEntry, FilesSettings } from "@/lib/files/service";
import type { PersonalAgentStatus } from "@/lib/services/personal-agent-status";
const session = vi.hoisted(() => ({
  ownerId: "synthetic-owner",
  vaultKey: "synthetic-memory-only" as string | null,
  vaultOwnerToken: "synthetic-token",
}));
const attempts = vi.hoisted(() => ({ capture: vi.fn(), started: vi.fn(), settled: vi.fn() }));
vi.mock("@/lib/observability/product-activity-client", () => ({
  captureProductAttempt: (...args: unknown[]) => {
    attempts.capture(...args);
    return { started: attempts.started, settled: attempts.settled };
  },
}));
const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }));
const files = vi.hoisted(() => ({
  list: vi.fn<
    (parent?: string) => Promise<{ entries: FileEntry[]; cursor: string }>
  >(async () => ({ entries: [], cursor: "" })),
  settings: vi.fn<() => Promise<FilesSettings>>(async () => ({
    revision: 1,
    analysis: false,
    automatic: false,
    excluded: [],
  })),
  createFolder: vi.fn(async () => ({})),
  mutate: vi.fn(async () => ({})),
  upload: vi.fn(),
  organize: vi.fn(),
  history: vi.fn(),
  job: vi.fn(),
  entry: vi.fn(),
  usagePage: vi.fn(async () => ({
    bytes: 101 * 1024 ** 3,
    files: 1,
    cursor: "",
  })),
  configure: vi.fn(),
  wikiOverview: vi.fn(async () => ({
    captureOptIn: false,
    migrationState: "v1_markdown_only",
    migrationRevision: 0,
    pages: [],
    candidateReceipts: [],
  })),
  wikiPage: vi.fn(),
  wikiSetOptIn: vi.fn(async () => ({ captureOptIn: true })),
  wikiSavePage: vi.fn(async () => ({ pageId: "wpg_0000000000000001", revision: 2 })),
  wikiConfirmCandidate: vi.fn(async () => ({ receiptId: "wpr_0000000000000001", state: "materialized" })),
  wikiForgetClaim: vi.fn(async () => ({
    pageId: "wpg_0000000000000001",
    revision: 2,
    outcomes: { logical_deletion: true, revoked_future_access: true },
  })),
  wikiRollbackClassic: vi.fn(async () => ({
    migrationState: "v1_markdown_only",
    migrationRevision: 2,
  })),
  wikiOptimize: vi.fn(async () => ({
    optimizationRunId: "wopt_1111222233334444",
    inspectedPageCount: 8,
    deduplicatedClaimCount: 2,
    staleRetiredCount: 1,
    structureRepairsCount: 1,
    protectedGrantScopes: ["attr.financial.accounts"],
    protectedGrantPagesCount: 1,
    protectedClaimsPreservedCount: 1,
    contradictions: [],
    hotDigestChars: 2400,
    hotDigestWithinBudget: true,
  })),
  wikiImportArchive: vi.fn(async () => ({
    provider: "chatgpt" as const,
    fileId: "a".repeat(32),
    pagesUpdated: 2,
    claimsImported: 3,
    claimsDeduplicated: 0,
    claimsSkippedTombstoned: 0,
    candidateCount: 1,
  })),
}));
vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()),
  useRouter: () => router,
}));
vi.mock("@/lib/files/service", () => ({ FilesService: files }));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: { uid: "synthetic-owner" }, userId: session.ownerId }),
}));
vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => session,
}));
vi.mock("@/components/profile/pkm-settings-shell", () => ({
  PkmSettingsShell: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));
vi.mock("@/components/files/files-organization-history", () => ({
  FilesOrganizationHistory: () => null,
}));
vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    getPersonalAgentStatus: vi.fn<() => Promise<PersonalAgentStatus>>(
      async () => ({
        filesActivationAvailable: false,
        hostingMode: "byoc",
        state: "active",
      }),
    ),
  },
}));
vi.mock("sonner", () => {
  const toast = {
    success: vi.fn(),
    error: vi.fn(),
    dismiss: vi.fn(),
    promise: vi.fn(),
  };
  toast.promise.mockImplementation((request, labels) => {
    const settled = request.then(
      (value: unknown) => {
        const result =
          typeof labels.success === "function"
            ? labels.success(value)
            : labels.success;
        if (result !== undefined) toast.success(result);
        return value;
      },
      (error: unknown) => {
        const result =
          typeof labels.error === "function"
            ? labels.error(error)
            : labels.error;
        if (result !== undefined) toast.error(result);
        throw error;
      },
    );
    return { unwrap: () => settled };
  });
  return { toast };
});

export function fileEntry(fields: Partial<FileEntry>): FileEntry {
  const name = fields.name ?? "notes.txt";
  return {
    id: "synthetic-file",
    name,
    originalName: name,
    parent: "root",
    kind: "file",
    size: 8,
    received: 8,
    receivedHash: "synthetic",
    state: "ready",
    revision: 1,
    ...fields,
  };
}

export { attempts, files, router, session };

beforeEach(() => {
  publishValidatedAuthSessionOwner(null);
  session.ownerId = "synthetic-owner";
  publishValidatedAuthSessionPrincipal({ firebaseUid: "synthetic-owner", ownerId: session.ownerId, accountGeneration: 0 });
});

/** Upload is ready once the library may be changed. */
export const filesReady = () =>
  waitFor(() => {
    if ((screen.getByRole("button", { name: "Upload", exact: true }) as HTMLButtonElement).disabled) throw new Error("Files is not ready");
  });
/** Opens the one Files menu and picks from it. */
export async function chooseFilesOption(name: string) {
  fireEvent.keyDown(await screen.findByRole("button", { name: "Files options" }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitem", { name, exact: true }));
}
