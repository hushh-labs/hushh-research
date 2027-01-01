// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/vault/session-epoch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/vault/session-epoch")>();
  return {
    ...actual,
    snapshotVaultSessionEpoch: () => 1,
    isVaultSessionEpochCurrent: () => true,
  };
});

vi.mock("@/lib/auth/session-owner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/session-owner")>();
  return {
    ...actual,
    snapshotValidatedAuthSessionPrincipal: () => ({ ownerId: "user_ui_1" }),
  };
});

import { LocalCloudMigrationDialog } from "@/components/local-one/local-cloud-migration-dialog";
import {
  saveMigrationCheckpoint,
  type CheckpointStorageLike,
  type CloudMigrationAdapter,
  type ReadOnlyLocalMigrationReader,
} from "@/lib/desktop/local-to-cloud-migration";

const VAULT_KEY = "c".repeat(64);
const OWNER_ID = "user_ui_1";

function createMemoryStorage(): CheckpointStorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

function makeDeps() {
  const localReader: ReadOnlyLocalMigrationReader = {
    vaultStatus: vi.fn(async () => "unlocked" as const),
    listChats: vi.fn(async () => [
      { id: "chat-a", title: "Alpha chat", updatedAt: "2026-12-20T10:00:00.000Z" },
    ]),
    openChat: vi.fn(async () => [
      {
        id: "msg-1",
        chatId: "chat-a",
        role: "user" as const,
        text: "Hello cloud",
        createdAt: "2026-12-20T10:00:00.000Z",
        status: "done" as const,
        cards: [],
      },
    ]),
    listFiles: vi.fn(async () => [
      { name: "memory.md" as const, text: "- Likes hiking", version: 1 },
    ]),
    listPlans: vi.fn(async () => ({
      tasks: [{ id: "t-1", title: "Book dentist", dueAt: "", completed: false }],
      schedules: [],
    })),
    listLibrary: vi.fn(async () => [
      {
        id: "f-1",
        kind: "file" as const,
        name: "guide.txt",
        folderId: null,
        updatedAt: 1,
        size: 4,
        mimeType: "text/plain",
        readable: true,
      },
      {
        id: "f-trash",
        kind: "file" as const,
        name: "skip.txt",
        folderId: null,
        updatedAt: 2,
        trashedAt: 10,
        size: 4,
        mimeType: "text/plain",
        readable: true,
      },
    ]),
    readLibraryFile: vi.fn(async () => new Uint8Array([104, 105])),
  };

  const savedCore: Array<{ docId: string; markdown: string }> = [];
  const cloudAdapter: CloudMigrationAdapter = {
    readState: vi.fn(async () => ({
      existingSessionIds: new Set<string>(),
      library: { entriesByPath: new Map() },
      memory: {
        coreFiles: {
          "memory.md": {
            markdown: "- Likes running",
            storedMarkdown: "- Likes running",
            persisted: true,
            isDefaultTemplate: false,
            updatedAt: "2026-12-01T00:00:00.000Z",
            privacyLevel: "standard",
          },
          "identity.md": {
            markdown: "",
            storedMarkdown: "",
            persisted: false,
            isDefaultTemplate: true,
            updatedAt: null,
            privacyLevel: "private",
          },
          "soul.md": {
            markdown: "",
            storedMarkdown: "",
            persisted: false,
            isDefaultTemplate: true,
            updatedAt: null,
            privacyLevel: "private",
          },
          "style.md": {
            markdown: "",
            storedMarkdown: "",
            persisted: false,
            isDefaultTemplate: true,
            updatedAt: null,
            privacyLevel: "private",
          },
        },
        forgottenTombstones: [],
        exemptIds: new Set<string>(),
        pageSensitivity: { memory: "standard" },
      },
      existingTaskIds: new Set<string>(),
      existingScheduleRequestIds: new Set<string>(),
      existingScheduleTitles: new Set<string>(),
    })),
    importChatSession: vi.fn(async () => ({ imported: 1, skipped: 0 })),
    createFolder: vi.fn(),
    uploadFile: vi.fn(async ({ name, parent }) => ({
      id: "c-f-1",
      name,
      originalName: name,
      parent,
      kind: "file" as const,
      size: 2,
      received: 2,
      receivedHash: "",
      state: "ready" as const,
      revision: 1,
    })),
    saveCoreFile: vi.fn(async ({ docId, markdown }) => {
      savedCore.push({ docId, markdown });
      return { saved: true };
    }),
    createTask: vi.fn(async () => ({ saved: true })),
    createSchedule: vi.fn(async () => ({ saved: true })),
    invalidateCaches: vi.fn(),
  };

  return { localReader, cloudAdapter, savedCore };
}

describe("LocalCloudMigrationDialog", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shows preview counts, conflict controls, and awaiting verification state after migration", async () => {
    const deps = makeDeps();
    const storage = createMemoryStorage();

    render(
      <LocalCloudMigrationDialog
        open
        onOpenChange={vi.fn()}
        migrationOverrides={{
          ownerId: OWNER_ID,
          cloudVaultKey: VAULT_KEY,
          vaultOwnerToken: "tok_test",
          localReader: deps.localReader,
          cloudAdapter: deps.cloudAdapter,
          checkpointStorage: storage,
        }}
      />,
    );

    expect(
      screen.getByText("Your local copy stays untouched until verified on another device."),
    ).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByTestId("migration-count-chats")).toHaveTextContent("1");
    });
    expect(screen.getByTestId("migration-count-files")).toHaveTextContent("1");
    expect(screen.getByTestId("migration-count-coreFiles")).toHaveTextContent("1");
    expect(screen.getByTestId("migration-count-tasks")).toHaveTextContent("1");
    expect(screen.getByText("1 trashed local item will stay excluded.")).toBeInTheDocument();
    expect(
      screen.getByText("Stricter private setting will be kept on 1 memory file."),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Keep local" }));
    fireEvent.click(screen.getByRole("button", { name: "Start migration" }));

    await waitFor(() => {
      expect(screen.getByTestId("migration-verification-status")).toHaveTextContent(
        "Waiting for confirmation on a second device.",
      );
    });
    expect(deps.savedCore[0]?.markdown).toBe("- Likes hiking");
  });

  it("offers Resume when a paused checkpoint exists", async () => {
    const deps = makeDeps();
    const storage = createMemoryStorage();
    saveMigrationCheckpoint(
      {
        schemaVersion: 1,
        ownerId: OWNER_ID,
        verificationStatus: "paused",
        startedAt: "2026-12-20T10:00:00.000Z",
        updatedAt: "2026-12-20T10:01:00.000Z",
        items: {},
        folderIdMap: { root: "root" },
        conflictChoices: {},
      },
      storage,
    );

    render(
      <LocalCloudMigrationDialog
        open
        onOpenChange={vi.fn()}
        migrationOverrides={{
          ownerId: OWNER_ID,
          cloudVaultKey: VAULT_KEY,
          vaultOwnerToken: "tok_test",
          localReader: deps.localReader,
          cloudAdapter: deps.cloudAdapter,
          checkpointStorage: storage,
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Resume" })).toBeInTheDocument();
    });
  });

  it("shows non-transferable metadata, paused schedule notice, separate counts, and Check verification", async () => {
    const deps = makeDeps();
    deps.localReader.openChat = vi.fn(async () => [
      {
        id: "msg-1",
        chatId: "chat-a",
        role: "user" as const,
        text: "Hello cloud",
        createdAt: "2026-12-20T10:00:00.000Z",
        status: "done" as const,
        cards: [{ id: "c-1", surface: { kind: "info" } }],
        attachments: [{ name: "shot.png", text: "", pictureId: "p-1" }],
        rating: "up" as const,
      },
    ]);
    const setSchedulePaused = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("__HUSHH_DESKTOP__", { agent: { setSchedulePaused } });
    deps.localReader.listPlans = vi.fn(async () => ({
      tasks: [{ id: "t-1", title: "Book dentist", dueAt: "", completed: true }],
      schedules: [
        {
          id: "s-1",
          title: "Morning brief",
          prompt: "Summarize news",
          repeat: "daily" as const,
          nextAt: "2027-01-10T08:00",
        },
      ],
    }));

    let savedReceipt: {
      migrationId: string;
      sourceDeviceId: string;
      completedAt: string;
      verifiedByDeviceId?: string;
      verifiedAt?: string;
    } | null = null;
    deps.cloudAdapter.readVerificationReceipt = vi.fn(async () => savedReceipt);
    deps.cloudAdapter.saveVerificationReceipt = vi.fn(async ({ receipt }) => {
      savedReceipt = receipt;
      return { saved: true };
    });

    const storage = createMemoryStorage();

    render(
      <LocalCloudMigrationDialog
        open
        onOpenChange={vi.fn()}
        migrationOverrides={{
          ownerId: OWNER_ID,
          cloudVaultKey: VAULT_KEY,
          vaultOwnerToken: "tok_test",
          localReader: deps.localReader,
          cloudAdapter: deps.cloudAdapter,
          checkpointStorage: storage,
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("migration-non-transferable")).toHaveTextContent(
        "1 picture, 1 card, 1 rating",
      );
    });
    expect(screen.getByTestId("migration-paused-schedules-notice")).toHaveTextContent(
      "paused on this computer",
    );

    fireEvent.click(screen.getByRole("button", { name: "Start migration" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Check verification" })).toBeInTheDocument();
    });

    savedReceipt = savedReceipt
      ? {
          ...savedReceipt,
          verifiedByDeviceId: "dev_second",
          verifiedAt: "2026-12-20T10:05:00.000Z",
        }
      : null;
    expect(setSchedulePaused).toHaveBeenCalledWith("s-1", true);
    fireEvent.click(screen.getByRole("button", { name: "Check verification" }));

    await waitFor(() => {
      expect(screen.getByTestId("migration-verification-status")).toHaveTextContent(
        "Verified on a second device.",
      );
    });
  });
});
