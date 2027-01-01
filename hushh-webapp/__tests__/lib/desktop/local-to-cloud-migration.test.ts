// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { beforeEach, describe, expect, it, vi } from "vitest";

const sessionEpochMock = vi.hoisted(() => ({
  epoch: 1,
}));

const authOwnerMock = vi.hoisted(() => ({
  ownerId: "user_cloud_1",
}));

vi.mock("@/lib/vault/session-epoch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/vault/session-epoch")>();
  return {
    ...actual,
    snapshotVaultSessionEpoch: () => sessionEpochMock.epoch,
    isVaultSessionEpochCurrent: (epoch: number) => sessionEpochMock.epoch === epoch,
  };
});

vi.mock("@/lib/auth/session-owner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/session-owner")>();
  return {
    ...actual,
    snapshotValidatedAuthSessionPrincipal: () => ({ ownerId: authOwnerMock.ownerId }),
  };
});

import type { LocalChatMessage, LocalChatSummary, LocalFile, LocalPlans } from "@/lib/desktop/agent";
import type { LocalItem } from "@/lib/desktop/library";
import {
  CHAT_CIPHERTEXT_PREFIX,
  ONE_APP_NAME,
  checkpointKeyForOwner,
  computeLocalTrashClosure,
  confirmSecondDeviceVerification,
  createReadOnlyLocalMigrationReader,
  loadMigrationCheckpoint,
  mergeCoreFileMarkdown,
  openSealedAdkSessionPayload,
  previewLocalToCloudMigration,
  reconcilePrivacyLevel,
  runLocalToCloudMigration,
  sealLocalChatSessionForCloud,
  toCloudSessionId,
  type CheckpointStorageLike,
  type CloudMigrationAdapter,
  type CloudMigrationState,
  type ReadOnlyLocalMigrationReader,
  type SealedMigrationChatSession,
} from "@/lib/desktop/local-to-cloud-migration";
import type { FileEntry } from "@/lib/files/service";
import { memoryClaimId } from "@/lib/pkm/memory-v3";

const CLOUD_VAULT_KEY = "a".repeat(64);
const WRONG_VAULT_KEY = "b".repeat(64);
const VAULT_OWNER_TOKEN = "tok_owner_test";
const OWNER_ID = "user_cloud_1";

function createMemoryStorage(): CheckpointStorageLike & { dump(): string } {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
    dump: () => JSON.stringify(Object.fromEntries(map.entries())),
  };
}

function makeFixtures() {
  const chats: LocalChatSummary[] = [
    { id: "chat-1", title: "Trip planning", updatedAt: "2026-12-20T10:00:00.000Z" },
    { id: "chat-2", title: "Budget notes", updatedAt: "2026-12-21T10:00:00.000Z" },
    { id: "chat-3", title: "Already imported chat", updatedAt: "2026-12-22T10:00:00.000Z" },
  ];
  const messagesByChat: Record<string, LocalChatMessage[]> = {
    "chat-1": [
      {
        id: "m1",
        chatId: "chat-1",
        role: "user",
        text: "SECRET_CHAT_TEXT_KYOTO",
        createdAt: "2026-12-20T09:59:00.000Z",
        status: "done",
        cards: [],
        attachments: [
          {
            name: "photo.jpg",
            text: "",
            pictureId: "pic-1",
            picture: "data:image/jpeg;base64,RAW_SHOULD_NOT_EMBED",
          },
        ],
      },
      {
        id: "m2",
        chatId: "chat-1",
        role: "assistant",
        text: "Pack comfortable walking shoes.",
        createdAt: "2026-12-20T10:00:00.000Z",
        status: "done",
        cards: [],
      },
    ],
    "chat-2": [
      {
        id: "m3",
        chatId: "chat-2",
        role: "user",
        text: "Track monthly rent.",
        createdAt: "2026-12-21T09:59:00.000Z",
        status: "done",
        cards: [],
      },
    ],
    "chat-3": [
      {
        id: "m4",
        chatId: "chat-3",
        role: "user",
        text: "Older chat.",
        createdAt: "2026-12-22T09:59:00.000Z",
        status: "done",
        cards: [],
      },
    ],
  };

  const libraryItems: LocalItem[] = [
    {
      id: "fld-docs",
      kind: "folder",
      name: "Docs",
      folderId: null,
      updatedAt: 100,
      size: 0,
      mimeType: "",
      readable: false,
    },
    {
      id: "file-notes",
      kind: "file",
      name: "notes.txt",
      folderId: "fld-docs",
      updatedAt: 101,
      size: 12,
      mimeType: "text/plain",
      readable: true,
    },
    {
      id: "file-dup",
      kind: "file",
      name: "existing.txt",
      folderId: null,
      updatedAt: 102,
      size: 5,
      mimeType: "text/plain",
      readable: true,
    },
    {
      id: "fld-trash",
      kind: "folder",
      name: "Old",
      folderId: null,
      updatedAt: 103,
      trashedAt: 200,
      size: 0,
      mimeType: "",
      readable: false,
    },
    {
      id: "file-inside-trash",
      kind: "file",
      name: "deleted.txt",
      folderId: "fld-trash",
      updatedAt: 104,
      size: 8,
      mimeType: "text/plain",
      readable: true,
    },
  ];

  const coreFiles: LocalFile[] = [
    {
      name: "memory.md",
      text: "- Prefers tea\n- Forgotten secret line\n- Lives in Austin",
      version: 2,
    },
    {
      name: "style.md",
      text: "- Keep replies concise",
      version: 1,
    },
  ];

  const plans: LocalPlans = {
    tasks: [
      { id: "task-1", title: "Renew passport", dueAt: "2027-01-10", completed: false },
      { id: "task-2", title: "Archive tax PDF", dueAt: "", completed: true },
    ],
    schedules: [
      {
        id: "sched-1",
        title: "Morning brief",
        prompt: "Summarize my day",
        repeat: "weekdays",
        nextAt: "2027-02-01T08:00:00.000Z",
      },
    ],
  };

  return { chats, messagesByChat, libraryItems, coreFiles, plans };
}

function makeReader(
  fixtures: ReturnType<typeof makeFixtures>,
  vaultStatusFn: () => Promise<"none" | "locked" | "unlocked"> = async () => "unlocked",
): ReadOnlyLocalMigrationReader {
  return {
    vaultStatus: vi.fn(vaultStatusFn),
    listChats: vi.fn(async () => fixtures.chats),
    openChat: vi.fn(async (chatId) => fixtures.messagesByChat[chatId] ?? []),
    listFiles: vi.fn(async () => fixtures.coreFiles),
    listPlans: vi.fn(async () => fixtures.plans),
    listLibrary: vi.fn(async () => fixtures.libraryItems),
    readLibraryFile: vi.fn(async () => new TextEncoder().encode("hello world!")),
  };
}

function makeCloudAdapter(initialState?: Partial<CloudMigrationState>) {
  const importedSessions = new Map<string, SealedMigrationChatSession>();
  const createdFolders = new Map<string, FileEntry>();
  const uploadedFiles = new Map<string, { entry: FileEntry; bytes: Uint8Array }>();
  const savedCoreFiles = new Map<string, { markdown: string; privacyLevel: string }>();
  const createdTasks = new Map<string, string>();
  const createdSchedules = new Map<string, string>();
  const invalidateCaches = vi.fn();

  const adapter: CloudMigrationAdapter = {
    readState: vi.fn(async () => ({
      existingSessionIds: initialState?.existingSessionIds ?? new Set(["local_chat-3"]),
      library: initialState?.library ?? {
        entriesByPath: new Map<string, FileEntry>([
          [
            "existing.txt",
            {
              id: "cloud-existing-file",
              name: "existing.txt",
              originalName: "existing.txt",
              parent: "root",
              kind: "file",
              size: 5,
              received: 5,
              receivedHash: "",
              state: "ready",
              revision: 1,
            },
          ],
        ]),
      },
      memory: initialState?.memory ?? {
        coreFiles: {
          "memory.md": {
            markdown: "- Prefers coffee",
            storedMarkdown: "- Prefers coffee",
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
        exemptIds: new Set(),
        pageSensitivity: { memory: "standard" },
      },
      existingTaskIds: initialState?.existingTaskIds ?? new Set(),
      existingScheduleRequestIds: initialState?.existingScheduleRequestIds ?? new Set(),
      existingScheduleTitles: initialState?.existingScheduleTitles ?? new Set(),
    })),
    importChatSession: vi.fn(async ({ session }) => {
      if (importedSessions.has(session.session_id)) {
        return { imported: 0, skipped: 1 };
      }
      importedSessions.set(session.session_id, session);
      return { imported: 1, skipped: 0 };
    }),
    createFolder: vi.fn(async ({ name, parent, requestId }) => {
      const existing = createdFolders.get(requestId);
      if (existing) return existing;
      const entry: FileEntry = {
        id: `cloud_folder_${createdFolders.size + 1}`,
        name,
        originalName: name,
        parent,
        kind: "folder",
        size: 0,
        received: 0,
        receivedHash: "",
        state: "ready",
        revision: 1,
      };
      createdFolders.set(requestId, entry);
      return entry;
    }),
    uploadFile: vi.fn(async ({ name, parent, requestId, bytes }) => {
      const existing = uploadedFiles.get(requestId);
      if (existing) return existing.entry;
      const entry: FileEntry = {
        id: `cloud_file_${uploadedFiles.size + 1}`,
        name,
        originalName: name,
        parent,
        kind: "file",
        size: bytes.byteLength,
        received: bytes.byteLength,
        receivedHash: "",
        state: "ready",
        revision: 1,
      };
      uploadedFiles.set(requestId, { entry, bytes });
      return entry;
    }),
    saveCoreFile: vi.fn(async ({ docId, markdown, privacyLevel }) => {
      savedCoreFiles.set(docId, { markdown, privacyLevel });
      return { saved: true };
    }),
    createTask: vi.fn(async ({ taskId, task }) => {
      if (createdTasks.has(taskId)) return { saved: true };
      createdTasks.set(taskId, task.title);
      return { saved: true };
    }),
    createSchedule: vi.fn(async ({ requestId, schedule }) => {
      if (createdSchedules.has(requestId)) {
        return { saved: false, skippedReason: "already_exists" };
      }
      createdSchedules.set(requestId, schedule.title);
      return { saved: true };
    }),
    invalidateCaches,
  };

  return {
    adapter,
    importedSessions,
    createdFolders,
    uploadedFiles,
    savedCoreFiles,
    createdTasks,
    createdSchedules,
    invalidateCaches,
  };
}

describe("local-to-cloud migration", () => {
  beforeEach(() => {
    sessionEpochMock.epoch = 1;
    authOwnerMock.ownerId = OWNER_ID;
  });

  it("seals local chats in the exact PodAdkSessionRepository AES-256-GCM format", async () => {
    const fixtures = makeFixtures();
    const sealed = await sealLocalChatSessionForCloud({
      ownerId: OWNER_ID,
      cloudVaultKey: CLOUD_VAULT_KEY,
      chat: fixtures.chats[0]!,
      messages: fixtures.messagesByChat["chat-1"]!,
    });

    expect(sealed.app_name).toBe(ONE_APP_NAME);
    expect(sealed.user_id).toBe(OWNER_ID);
    expect(sealed.session_id).toBe(await toCloudSessionId("chat-1"));
    expect(sealed.payload_ciphertext.startsWith(CHAT_CIPHERTEXT_PREFIX)).toBe(true);
    expect(sealed.payload_algorithm).toBe("aes-256-gcm");
    expect(sealed.payload_ciphertext).not.toContain("SECRET_CHAT_TEXT_KYOTO");
    expect(sealed.payload_ciphertext).not.toContain("RAW_SHOULD_NOT_EMBED");

    const opened = await openSealedAdkSessionPayload({
      cloudVaultKey: CLOUD_VAULT_KEY,
      session: sealed,
    });
    expect(opened.appName).toBe("hussh_one");
    expect(opened.userId).toBe(OWNER_ID);
    expect(opened.id).toBe(sealed.session_id);
    expect(opened.state["hussh:is_main_chat"]).toBe(false);
    expect(opened.state["hussh:thread_title"]).toBe("Trip planning");
    expect(opened.state["hussh:source"]).toBe("local_desktop");
    expect(opened.events).toHaveLength(2);
    expect(opened.events[0]?.content.role).toBe("user");
    expect(opened.events[0]?.content.parts[0]?.text).toContain("SECRET_CHAT_TEXT_KYOTO");
    expect(opened.events[0]?.content.parts[0]?.text).toContain("[Picture attached on this computer: photo.jpg]");
    expect(opened.events[0]?.content.parts[0]?.text).not.toContain("RAW_SHOULD_NOT_EMBED");
    expect(opened.events[1]?.author).toBe("hussh_one");
    expect(opened.events[1]?.content.role).toBe("model");

    await expect(
      openSealedAdkSessionPayload({
        cloudVaultKey: WRONG_VAULT_KEY,
        session: sealed,
      }),
    ).rejects.toThrow();

    await expect(
      openSealedAdkSessionPayload({
        cloudVaultKey: CLOUD_VAULT_KEY,
        session: { ...sealed, session_id: "local_tampered" },
      }),
    ).rejects.toThrow();
  });

  it("previews counts, excludes trashed folders/children and forgotten entries, and classifies conflicts", async () => {
    const fixtures = makeFixtures();
    const forgottenId = await memoryClaimId("Forgotten secret line");
    const reader = makeReader(fixtures);
    const cloud = makeCloudAdapter({
      memory: {
        coreFiles: {
          "memory.md": {
            markdown: "- Prefers coffee",
            storedMarkdown: "- Prefers coffee",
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
        forgottenTombstones: [forgottenId],
        exemptIds: new Set(),
        pageSensitivity: { memory: "standard" },
      },
    });
    const storage = createMemoryStorage();

    expect(computeLocalTrashClosure(fixtures.libraryItems)).toEqual(
      new Set(["fld-trash", "file-inside-trash"]),
    );

    const preview = await previewLocalToCloudMigration({
      ownerId: OWNER_ID,
      cloudVaultKey: CLOUD_VAULT_KEY,
      vaultOwnerToken: VAULT_OWNER_TOKEN,
      localReader: reader,
      cloudAdapter: cloud.adapter,
      checkpointStorage: storage,
    });

    expect(preview.counts).toEqual({
      chats: 3,
      folders: 1,
      files: 2,
      coreFiles: 2,
      tasks: 2,
      schedules: 1,
    });
    expect(preview.excludedTrashedCount).toBe(2);
    expect(preview.excludedForgottenLinesCount).toBe(1);
    expect(preview.stricterPrivacyCount).toBe(1);
    expect(preview.conflicts.map((c) => c.kind)).toEqual([
      "already_imported_chat",
      "duplicate_file",
      "core_file_diff",
    ]);
    expect(preview.conflicts.find((c) => c.kind === "core_file_diff")?.preservedPrivacy).toBe(
      "private",
    );
    expect(reconcilePrivacyLevel("private", "standard")).toBe("private");
    expect(reconcilePrivacyLevel("standard", "private")).toBe("private");
    expect(reconcilePrivacyLevel("standard", "standard")).toBe("standard");
  });

  it("stops halfway on abort and resumes cleanly with zero missing and zero duplicate items", async () => {
    const fixtures = makeFixtures();
    const forgottenId = await memoryClaimId("Forgotten secret line");
    const reader = makeReader(fixtures);
    const cloud = makeCloudAdapter({
      memory: {
        coreFiles: {
          "memory.md": {
            markdown: "- Prefers coffee",
            storedMarkdown: "- Prefers coffee",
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
        forgottenTombstones: [forgottenId],
        exemptIds: new Set(),
        pageSensitivity: { memory: "standard" },
      },
    });
    const storage = createMemoryStorage();
    const controller = new AbortController();

    const firstRun = await runLocalToCloudMigration({
      ownerId: OWNER_ID,
      cloudVaultKey: CLOUD_VAULT_KEY,
      vaultOwnerToken: VAULT_OWNER_TOKEN,
      localReader: reader,
      cloudAdapter: cloud.adapter,
      checkpointStorage: storage,
      conflictChoices: { "memory.md": "merge_both" },
      signal: controller.signal,
      onProgress: (progress) => {
        if (progress.completed >= 1 && !controller.signal.aborted) {
          controller.abort();
        }
      },
    });

    expect(firstRun.status).toBe("paused");
    expect(cloud.importedSessions.size).toBe(1);

    // Checkpoint must be opaque: zero plaintext messages, titles, or vault keys.
    const rawCheckpoint = storage.dump();
    expect(rawCheckpoint).not.toContain("SECRET_CHAT_TEXT_KYOTO");
    expect(rawCheckpoint).not.toContain("Trip planning");
    expect(rawCheckpoint).not.toContain(CLOUD_VAULT_KEY);
    expect(rawCheckpoint).not.toContain(VAULT_OWNER_TOKEN);

    const resumed = await runLocalToCloudMigration({
      ownerId: OWNER_ID,
      cloudVaultKey: CLOUD_VAULT_KEY,
      vaultOwnerToken: VAULT_OWNER_TOKEN,
      localReader: reader,
      cloudAdapter: cloud.adapter,
      checkpointStorage: storage,
      resume: true,
    });

    expect(resumed.status).toBe("awaiting_second_device_verification");
    expect(resumed.failed).toBe(0);
    // 2 new chats imported (chat-3 skipped as already existing in cloud).
    expect(cloud.importedSessions.size).toBe(2);
    expect(cloud.adapter.importChatSession).toHaveBeenCalledTimes(2);
    // Only non-trashed folder and non-duplicate file created.
    expect(cloud.createdFolders.size).toBe(1);
    expect(cloud.uploadedFiles.size).toBe(1);
    const savedFile = Array.from(cloud.uploadedFiles.values())[0]!;
    expect(savedFile.entry.name).toBe("notes.txt");
    expect(savedFile.entry.parent).toBe("cloud_folder_1");
    // Forgotten line excluded from merged memory.md; stricter privacy kept.
    const savedMemory = cloud.savedCoreFiles.get("memory.md");
    expect(savedMemory?.privacyLevel).toBe("private");
    expect(savedMemory?.markdown).toContain("Prefers coffee");
    expect(savedMemory?.markdown).toContain("Prefers tea");
    expect(savedMemory?.markdown).not.toContain("Forgotten secret line");
    // Tasks & schedules migrated once.
    expect(cloud.createdTasks.size).toBe(2);
    expect(cloud.createdSchedules.size).toBe(1);

    const confirmed = confirmSecondDeviceVerification(OWNER_ID, "iPhone 16 Pro", storage);
    expect(confirmed?.verificationStatus).toBe("verified_on_second_device");
    expect(loadMigrationCheckpoint(OWNER_ID, storage)?.verifiedDeviceLabel).toBe("iPhone 16 Pro");
    expect(storage.getItem(checkpointKeyForOwner(OWNER_ID))).toBeTruthy();
  });

  it("aborts cleanly when cloud or local vault locks mid-migration", async () => {
    const fixtures = makeFixtures();
    const reader = makeReader(fixtures);
    const cloud = makeCloudAdapter();
    const storage = createMemoryStorage();

    const epochAbort = await runLocalToCloudMigration({
      ownerId: OWNER_ID,
      cloudVaultKey: CLOUD_VAULT_KEY,
      vaultOwnerToken: VAULT_OWNER_TOKEN,
      localReader: reader,
      cloudAdapter: cloud.adapter,
      checkpointStorage: storage,
      onProgress: (progress) => {
        if (progress.completed >= 1) {
          sessionEpochMock.epoch = 2;
        }
      },
    });
    expect(epochAbort.status).toBe("vault_locked");
    expect(epochAbort.checkpoint?.verificationStatus).toBe("paused");

    sessionEpochMock.epoch = 1;
    let statusChecks = 0;
    const lockingReader = makeReader(fixtures, async () => {
      statusChecks += 1;
      return statusChecks <= 3 ? "unlocked" : "locked";
    });
    const localAbort = await runLocalToCloudMigration({
      ownerId: OWNER_ID,
      cloudVaultKey: CLOUD_VAULT_KEY,
      vaultOwnerToken: VAULT_OWNER_TOKEN,
      localReader: lockingReader,
      cloudAdapter: makeCloudAdapter().adapter,
      checkpointStorage: createMemoryStorage(),
    });
    expect(localAbort.status).toBe("vault_locked");
  });

  it("never calls mutate or delete methods on the local desktop vault bridge", async () => {
    const fixtures = makeFixtures();
    const forbidden = {
      deleteChat: vi.fn(),
      renameChat: vi.fn(),
      send: vi.fn(),
      deleteExchange: vi.fn(),
      saveFile: vi.fn(),
      setTaskCompleted: vi.fn(),
      removePlan: vi.fn(),
      add: vi.fn(),
      createFolder: vi.fn(),
      rename: vi.fn(),
      move: vi.fn(),
      trash: vi.fn(),
      restore: vi.fn(),
      remove: vi.fn(),
      lock: vi.fn(),
    };
    const prevBridge = window.__HUSHH_DESKTOP__;
    window.__HUSHH_DESKTOP__ = {
      vault: {
        status: vi.fn(async () => "unlocked" as const),
        lock: forbidden.lock,
        create: vi.fn(),
        unlock: vi.fn(),
        recover: vi.fn(),
        backUp: vi.fn(),
        lastBackup: vi.fn(),
        chooseBackup: vi.fn(),
        restore: vi.fn(),
        onState: vi.fn(() => () => undefined),
      },
      agent: {
        listChats: vi.fn(async () => fixtures.chats),
        openChat: vi.fn(async (id: string) => fixtures.messagesByChat[id] ?? []),
        listFiles: vi.fn(async () => fixtures.coreFiles),
        listPlans: vi.fn(async () => fixtures.plans),
        renameChat: forbidden.renameChat,
        deleteChat: forbidden.deleteChat,
        searchChats: vi.fn(),
        send: forbidden.send,
        readPicture: vi.fn(),
        regenerate: vi.fn(),
        deleteExchange: forbidden.deleteExchange,
        rateReply: vi.fn(),
        stop: vi.fn(),
        cardAction: vi.fn(),
        saveFile: forbidden.saveFile,
        setTaskCompleted: forbidden.setTaskCompleted,
        removePlan: forbidden.removePlan,
        getFeed: vi.fn(),
        hideFeedCard: vi.fn(),
        onNotice: vi.fn(() => () => undefined),
        onMessage: vi.fn(() => () => undefined),
      },
      library: {
        list: vi.fn(async () => fixtures.libraryItems),
        read: vi.fn(async () => new Uint8Array([1, 2, 3])),
        readWords: vi.fn(),
        search: vi.fn(),
        add: forbidden.add,
        createFolder: forbidden.createFolder,
        rename: forbidden.rename,
        move: forbidden.move,
        trash: forbidden.trash,
        restore: forbidden.restore,
        remove: forbidden.remove,
      },
    } as unknown as Window["__HUSHH_DESKTOP__"];

    try {
      const reader = createReadOnlyLocalMigrationReader();
      const cloud = makeCloudAdapter();
      const result = await runLocalToCloudMigration({
        ownerId: OWNER_ID,
        cloudVaultKey: CLOUD_VAULT_KEY,
        vaultOwnerToken: VAULT_OWNER_TOKEN,
        localReader: reader,
        cloudAdapter: cloud.adapter,
        checkpointStorage: createMemoryStorage(),
      });
      expect(result.status).toBe("awaiting_second_device_verification");
      for (const spy of Object.values(forbidden)) {
        expect(spy).not.toHaveBeenCalled();
      }
    } finally {
      window.__HUSHH_DESKTOP__ = prevBridge;
    }
  });

  it("merges markdown without duplicating existing cloud lines", () => {
    const merged = mergeCoreFileMarkdown(
      "- Prefers tea\n- Lives in Austin\n- Prefers coffee",
      "# Memory\n- Prefers coffee",
    );
    expect(merged).toContain("- Prefers coffee");
    expect(merged).toContain("- Prefers tea");
    expect(merged).toContain("- Lives in Austin");
    expect(merged.match(/Prefers coffee/gi)).toHaveLength(1);
  });
});
