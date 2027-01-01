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
  checkMigrationVerificationReceipt,
  checkpointKeyForOwner,
  computeLocalTrashClosure,
  computePodFileChainHash,
  computeScheduleDedupHash,
  confirmSecondDeviceVerification,
  createDefaultCloudMigrationAdapter,
  createReadOnlyLocalMigrationReader,
  loadMigrationCheckpoint,
  mergeCoreFileMarkdown,
  openSealedAdkSessionPayload,
  previewLocalToCloudMigration,
  reconcilePrivacyLevel,
  runLocalToCloudMigration,
  sealLocalChatSessionForCloud,
  sealLocalChatSessionsForCloud,
  toCloudSessionId,
  verifyCloudMigrationOnSecondDevice,
  type CheckpointStorageLike,
  type CloudMigrationAdapter,
  type CloudMigrationState,
  type ReadOnlyLocalMigrationReader,
  type SealedMigrationChatSession,
} from "@/lib/desktop/local-to-cloud-migration";
import type { FileEntry } from "@/lib/files/service";
import { memoryClaimId, reconcileMemorySensitivity } from "@/lib/pkm/memory-v3";
import type { LocalMigrationVerificationReceipt } from "@/lib/services/todo-list-pkm-service";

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
      setSchedulePaused: async () => {},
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
      setSchedulePaused: async () => {},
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
      setSchedulePaused: async () => {},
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
      setSchedulePaused: async () => {},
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
        setSchedulePaused: async () => {},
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

  it("fails preview honestly when cloud read fails with 501/5xx/network error", async () => {
    const fixtures = makeFixtures();
    const localReader: ReadOnlyLocalMigrationReader = {
      vaultStatus: vi.fn(async () => "unlocked" as const),
      listChats: vi.fn(async () => fixtures.chats),
      openChat: vi.fn(async (id) => fixtures.messagesByChat[id] ?? []),
      listFiles: vi.fn(async () => fixtures.coreFiles),
      listPlans: vi.fn(async () => fixtures.plans),
      listLibrary: vi.fn(async () => fixtures.libraryItems),
      readLibraryFile: vi.fn(async () => new Uint8Array([1, 2, 3])),
    };
    const cloud = makeCloudAdapter();
    cloud.adapter.readState = vi.fn(async () => {
      throw new Error("CLOUD_PREVIEW_READ_FAILED:chats:501");
    });

    await expect(
      previewLocalToCloudMigration({
        ownerId: OWNER_ID,
        cloudVaultKey: CLOUD_VAULT_KEY,
        vaultOwnerToken: VAULT_OWNER_TOKEN,
        localReader,
        cloudAdapter: cloud.adapter,
        checkpointStorage: createMemoryStorage(),
      }),
    ).rejects.toThrow("CLOUD_PREVIEW_READ_FAILED:chats:501");
  });

  it("verifies migration receipt on a second device and promotes awaiting state", async () => {
    const fixtures = makeFixtures();
    const localReader: ReadOnlyLocalMigrationReader = {
      vaultStatus: vi.fn(async () => "unlocked" as const),
      listChats: vi.fn(async () => [fixtures.chats[0]!]),
      openChat: vi.fn(async () => fixtures.messagesByChat["chat-1"]!),
      listFiles: vi.fn(async () => []),
      listPlans: vi.fn(async () => ({ tasks: [], schedules: [] })),
      listLibrary: vi.fn(async () => []),
      readLibraryFile: vi.fn(async () => new Uint8Array()),
    };
    let storedReceipt: LocalMigrationVerificationReceipt | null = null;
    const cloud = makeCloudAdapter();
    cloud.adapter.readVerificationReceipt = vi.fn(async () => storedReceipt);
    cloud.adapter.saveVerificationReceipt = vi.fn(async ({ receipt }) => {
      storedReceipt = receipt;
      return { saved: true };
    });

    const firstDeviceStorage = createMemoryStorage();
    const secondDeviceStorage = createMemoryStorage();

    const migrated = await runLocalToCloudMigration({
      setSchedulePaused: async () => {},
      ownerId: OWNER_ID,
      cloudVaultKey: CLOUD_VAULT_KEY,
      vaultOwnerToken: VAULT_OWNER_TOKEN,
      localReader,
      cloudAdapter: cloud.adapter,
      checkpointStorage: firstDeviceStorage,
    });
    expect(migrated.status).toBe("awaiting_second_device_verification");
    expect(storedReceipt).not.toBeNull();
    expect(storedReceipt?.verifiedAt).toBeUndefined();

    // Same device MUST NOT self-verify.
    const sameDevice = await verifyCloudMigrationOnSecondDevice({
      ownerId: OWNER_ID,
      cloudVaultKey: CLOUD_VAULT_KEY,
      vaultOwnerToken: VAULT_OWNER_TOKEN,
      cloudAdapter: cloud.adapter,
      checkpointStorage: firstDeviceStorage,
    });
    expect(sameDevice.verified).toBe(false);

    // Different device automatically verifies the receipt.
    const secondDevice = await verifyCloudMigrationOnSecondDevice({
      ownerId: OWNER_ID,
      cloudVaultKey: CLOUD_VAULT_KEY,
      vaultOwnerToken: VAULT_OWNER_TOKEN,
      cloudAdapter: cloud.adapter,
      checkpointStorage: secondDeviceStorage,
    });
    expect(secondDevice.verified).toBe(true);
    expect(storedReceipt?.verifiedAt).toBeTruthy();

    // First computer checks receipt and completes verification.
    const checked = await checkMigrationVerificationReceipt({
      ownerId: OWNER_ID,
      cloudVaultKey: CLOUD_VAULT_KEY,
      vaultOwnerToken: VAULT_OWNER_TOKEN,
      cloudAdapter: cloud.adapter,
      checkpointStorage: firstDeviceStorage,
    });
    expect(checked.verified).toBe(true);
    expect(checked.checkpoint?.verificationStatus).toBe("verified_on_second_device");
  });

  it("persists stricter private label on core pages without downgrading", () => {
    const baseMarkdown = "<!-- PAGE: memory -->\n# Memory\n- Likes coffee\n";
    const upgraded = reconcileMemorySensitivity({
      previous: {
        schema_version: "one.memory.sensitivity.v1",
        pages: { memory: "standard" },
      },
      markdown: baseMarkdown,
      corePagePrivacy: { memory: "private" },
    });
    expect(upgraded.pages.memory).toBe("private");

    const cannotDowngrade = reconcileMemorySensitivity({
      previous: upgraded,
      markdown: baseMarkdown,
      corePagePrivacy: { memory: "standard" },
    });
    expect(cannotDowngrade.pages.memory).toBe("private");
  });

  it("surfaces duplicate_file conflict when content differs and tracks skipped separately from completed", async () => {
    const localBytes = new Uint8Array([1, 2, 3, 4, 5]);
    const differentCloudBytes = new Uint8Array([9, 8, 7, 6, 5]);
    const differentCloudHash = await computePodFileChainHash(differentCloudBytes);
    const localReader: ReadOnlyLocalMigrationReader = {
      vaultStatus: vi.fn(async () => "unlocked" as const),
      listChats: vi.fn(async () => []),
      openChat: vi.fn(async () => []),
      listFiles: vi.fn(async () => []),
      listPlans: vi.fn(async () => ({ tasks: [], schedules: [] })),
      listLibrary: vi.fn(async () => [
        {
          id: "file-diff",
          kind: "file" as const,
          name: "report.txt",
          folderId: null,
          updatedAt: 100,
          size: localBytes.byteLength,
          mimeType: "text/plain",
          readable: true,
        },
      ]),
      readLibraryFile: vi.fn(async () => localBytes),
    };
    const cloud = makeCloudAdapter();
    cloud.adapter.readState = vi.fn(async () => ({
      existingSessionIds: new Set<string>(),
      library: {
        entriesByPath: new Map([
          [
            "report.txt",
            {
              id: "cloud-report",
              name: "report.txt",
              originalName: "report.txt",
              parent: "root",
              kind: "file" as const,
              size: differentCloudBytes.byteLength,
              received: differentCloudBytes.byteLength,
              receivedHash: differentCloudHash,
              state: "ready" as const,
              revision: 1,
            },
          ],
        ]),
      },
      memory: {
        coreFiles: {
          "memory.md": { markdown: "", storedMarkdown: "", persisted: false, isDefaultTemplate: true, updatedAt: null, privacyLevel: "private" as const },
          "identity.md": { markdown: "", storedMarkdown: "", persisted: false, isDefaultTemplate: true, updatedAt: null, privacyLevel: "private" as const },
          "soul.md": { markdown: "", storedMarkdown: "", persisted: false, isDefaultTemplate: true, updatedAt: null, privacyLevel: "private" as const },
          "style.md": { markdown: "", storedMarkdown: "", persisted: false, isDefaultTemplate: true, updatedAt: null, privacyLevel: "private" as const },
        },
        forgottenTombstones: [],
        exemptIds: new Set<string>(),
        pageSensitivity: {},
      },
      existingTaskIds: new Set<string>(),
      existingScheduleRequestIds: new Set<string>(),
      existingScheduleTitles: new Set<string>(),
    }));

    const preview = await previewLocalToCloudMigration({
      ownerId: OWNER_ID,
      cloudVaultKey: CLOUD_VAULT_KEY,
      vaultOwnerToken: VAULT_OWNER_TOKEN,
      localReader,
      cloudAdapter: cloud.adapter,
      checkpointStorage: createMemoryStorage(),
    });
    const dup = preview.conflicts.find((c) => c.localId === "file-diff");
    expect(dup?.kind).toBe("duplicate_file");
    expect(dup?.requiresChoice).toBe(true);

    // keep_cloud counts strictly as skipped, NOT imported.
    const skippedRun = await runLocalToCloudMigration({
      setSchedulePaused: async () => {},
      ownerId: OWNER_ID,
      cloudVaultKey: CLOUD_VAULT_KEY,
      vaultOwnerToken: VAULT_OWNER_TOKEN,
      localReader,
      cloudAdapter: cloud.adapter,
      checkpointStorage: createMemoryStorage(),
      fileConflictChoices: { "file-diff": "keep_cloud" },
    });
    expect(skippedRun.imported.files).toBe(0);
    expect(skippedRun.skipped).toBe(1);

    // keep_local_rename uploads under a non-colliding sibling name and counts as imported.
    const renameRun = await runLocalToCloudMigration({
      setSchedulePaused: async () => {},
      ownerId: OWNER_ID,
      cloudVaultKey: CLOUD_VAULT_KEY,
      vaultOwnerToken: VAULT_OWNER_TOKEN,
      localReader,
      cloudAdapter: cloud.adapter,
      checkpointStorage: createMemoryStorage(),
      fileConflictChoices: { "file-diff": "keep_local_rename" },
    });
    expect(renameRun.imported.files).toBe(1);
    expect(renameRun.skipped).toBe(0);
    expect(Array.from(cloud.uploadedFiles.values())[0]?.entry.name).toBe(
      "report (from this computer).txt",
    );
  });

  it("fails child files when parent folder creation fails and retries cleanly on resume", async () => {
    let failFolderOnce = true;
    const localReader: ReadOnlyLocalMigrationReader = {
      vaultStatus: vi.fn(async () => "unlocked" as const),
      listChats: vi.fn(async () => []),
      openChat: vi.fn(async () => []),
      listFiles: vi.fn(async () => []),
      listPlans: vi.fn(async () => ({ tasks: [], schedules: [] })),
      listLibrary: vi.fn(async () => [
        {
          id: "fld-parent",
          kind: "folder" as const,
          name: "Projects",
          folderId: null,
          updatedAt: 1,
          size: 0,
          mimeType: "",
          readable: false,
        },
        {
          id: "file-child",
          kind: "file" as const,
          name: "plan.txt",
          folderId: "fld-parent",
          updatedAt: 2,
          size: 3,
          mimeType: "text/plain",
          readable: true,
        },
      ]),
      readLibraryFile: vi.fn(async () => new Uint8Array([1, 2, 3])),
    };
    const uploadedParents: string[] = [];
    const cloud = makeCloudAdapter();
    cloud.adapter.createFolder = vi.fn(async ({ name, parent }) => {
      if (failFolderOnce) {
        failFolderOnce = false;
        throw new Error("POD_FILES_CREATE_FOLDER_FAILED:503");
      }
      return {
        id: "cloud-fld-parent",
        name,
        originalName: name,
        parent,
        kind: "folder" as const,
        size: 0,
        received: 0,
        receivedHash: "",
        state: "ready" as const,
        revision: 1,
      };
    });
    cloud.adapter.uploadFile = vi.fn(async ({ name, parent }) => {
      uploadedParents.push(parent);
      return {
        id: "cloud-file-child",
        name,
        originalName: name,
        parent,
        kind: "file" as const,
        size: 3,
        received: 3,
        receivedHash: "",
        state: "ready" as const,
        revision: 1,
      };
    });

    const storage = createMemoryStorage();
    const first = await runLocalToCloudMigration({
      setSchedulePaused: async () => {},
      ownerId: OWNER_ID,
      cloudVaultKey: CLOUD_VAULT_KEY,
      vaultOwnerToken: VAULT_OWNER_TOKEN,
      localReader,
      cloudAdapter: cloud.adapter,
      checkpointStorage: storage,
    });
    expect(first.status).toBe("failed");
    expect(first.failed).toBe(2);
    expect(uploadedParents).toHaveLength(0);
    expect(first.checkpoint?.items["files:file-child"]?.reason).toBe("parent_folder_failed");

    const resumed = await runLocalToCloudMigration({
      setSchedulePaused: async () => {},
      ownerId: OWNER_ID,
      cloudVaultKey: CLOUD_VAULT_KEY,
      vaultOwnerToken: VAULT_OWNER_TOKEN,
      localReader,
      cloudAdapter: cloud.adapter,
      checkpointStorage: storage,
      resume: true,
    });
    expect(resumed.status).toBe("awaiting_second_device_verification");
    expect(uploadedParents).toEqual(["cloud-fld-parent"]);
  });

  it("counts non-transferable chat metadata and splits large chats into ordered chunks", async () => {
    const messages: LocalChatMessage[] = [
      {
        id: "m-pic",
        chatId: "chat-meta",
        role: "user",
        text: "Look at this photo",
        createdAt: "2026-12-20T10:00:00.000Z",
        status: "done",
        cards: [{ id: "card-1", surface: { kind: "summary" } }],
        attachments: [{ name: "a.png", text: "", pictureId: "pic-1" }],
        rating: "up",
      },
      {
        id: "m-rat",
        chatId: "chat-meta",
        role: "assistant",
        text: "Nice photo",
        createdAt: "2026-12-20T10:01:00.000Z",
        status: "done",
        cards: [],
        rating: "down",
      },
    ];
    const localReader: ReadOnlyLocalMigrationReader = {
      vaultStatus: vi.fn(async () => "unlocked" as const),
      listChats: vi.fn(async () => [
        { id: "chat-meta", title: "Photos", updatedAt: "2026-12-20T10:01:00.000Z" },
      ]),
      openChat: vi.fn(async () => messages),
      listFiles: vi.fn(async () => []),
      listPlans: vi.fn(async () => ({ tasks: [], schedules: [] })),
      listLibrary: vi.fn(async () => []),
      readLibraryFile: vi.fn(async () => new Uint8Array()),
    };
    const preview = await previewLocalToCloudMigration({
      ownerId: OWNER_ID,
      cloudVaultKey: CLOUD_VAULT_KEY,
      vaultOwnerToken: VAULT_OWNER_TOKEN,
      localReader,
      cloudAdapter: makeCloudAdapter().adapter,
      checkpointStorage: createMemoryStorage(),
    });
    expect(preview.nonTransferableMetadata).toEqual({
      pictures: 1,
      cards: 1,
      ratings: 2,
    });

    // Split a chat across ordered chunks using a small test byte cap.
    const bigMessages: LocalChatMessage[] = Array.from({ length: 8 }, (_, idx) => ({
      id: `bm-${idx}`,
      chatId: "chat-big",
      role: idx % 2 === 0 ? "user" : "assistant",
      text: `Message ${idx}: ` + "x".repeat(700),
      createdAt: `2026-12-20T10:0${idx}:00.000Z`,
      status: "done",
      cards: [],
    }));
    const parts = await sealLocalChatSessionsForCloud({
      ownerId: OWNER_ID,
      cloudVaultKey: CLOUD_VAULT_KEY,
      chat: { id: "chat-big", title: "Long talk", updatedAt: "2026-12-20T10:10:00.000Z" },
      messages: bigMessages,
      maxPayloadBytes: 3500,
    });
    expect(parts.length).toBeGreaterThan(1);
    const openedFirst = await openSealedAdkSessionPayload({
      cloudVaultKey: CLOUD_VAULT_KEY,
      session: parts[0]!,
    });
    expect(openedFirst.state["hussh:thread_title"]).toBe(`Long talk (Part 1 of ${parts.length})`);

    // Single message over cap fails cleanly with explicit error instead of looping.
    await expect(
      sealLocalChatSessionsForCloud({
        ownerId: OWNER_ID,
        cloudVaultKey: CLOUD_VAULT_KEY,
        chat: { id: "chat-huge", title: "Huge", updatedAt: "2026-12-20T10:10:00.000Z" },
        messages: [
          {
            id: "only-msg",
            chatId: "chat-huge",
            role: "user",
            text: "z".repeat(4000),
            createdAt: "2026-12-20T10:10:00.000Z",
            status: "done",
            cards: [],
          },
        ],
        maxPayloadBytes: 2048,
      }),
    ).rejects.toThrow("MIGRATION_SINGLE_MESSAGE_TOO_LARGE:chat-huge:only-msg");
  });

  it("migrates same-title distinct schedules without collision and pauses them here", async () => {
    const schedules = [
      {
        id: "sched-a",
        title: "Daily summary",
        prompt: "Summarize work emails",
        repeat: "daily" as const,
        nextAt: "2027-01-10T08:00",
      },
      {
        id: "sched-b",
        title: "Daily summary",
        prompt: "Summarize family calendar",
        repeat: "daily" as const,
        nextAt: "2027-01-10T18:00",
      },
    ];
    expect(await computeScheduleDedupHash(schedules[0]!)).not.toBe(
      await computeScheduleDedupHash(schedules[1]!),
    );
    const localReader: ReadOnlyLocalMigrationReader = {
      vaultStatus: vi.fn(async () => "unlocked" as const),
      listChats: vi.fn(async () => []),
      openChat: vi.fn(async () => []),
      listFiles: vi.fn(async () => []),
      listPlans: vi.fn(async () => ({ tasks: [], schedules })),
      listLibrary: vi.fn(async () => []),
      readLibraryFile: vi.fn(async () => new Uint8Array()),
    };
    const cloud = makeCloudAdapter();
    const paused = vi.fn(async () => {});
    const result = await runLocalToCloudMigration({
      setSchedulePaused: paused,
      ownerId: OWNER_ID,
      cloudVaultKey: CLOUD_VAULT_KEY,
      vaultOwnerToken: VAULT_OWNER_TOKEN,
      localReader,
      cloudAdapter: cloud.adapter,
      checkpointStorage: createMemoryStorage(),
    });
    expect(result.imported.schedules).toBe(2);
    expect(cloud.createdSchedules.size).toBe(2);
    expect(paused.mock.calls).toEqual([["sched-a", true], ["sched-b", true]]);
  });

  // Guards a person's own schedule: it stops here only when the cloud has, or may have, a copy.
  it.each([
    ["the agent can't schedule", async () => ({ saved: false, skippedReason: "schedule_unavailable" }), false],
    ["the agent refuses it", async () => { throw new Error("POD_SCHEDULE_CREATE_FAILED:422"); }, false],
    ["the answer is lost", async () => { throw new TypeError("network"); }, true],
    ["the agent fails midway", async () => { throw new Error("POD_SCHEDULE_CREATE_FAILED:502"); }, true],
  ])("when %s, the schedule here ends up paused or not", async (_, createSchedule, expected) => {
    const schedule = { id: "sched-a", title: "Brief", prompt: "News", repeat: "daily" as const, nextAt: "2027-01-10T08:00" };
    let paused = false;
    const options = {
      setSchedulePaused: async (_id: string, value: boolean) => { paused = value; },
      ownerId: OWNER_ID,
      cloudVaultKey: CLOUD_VAULT_KEY,
      vaultOwnerToken: VAULT_OWNER_TOKEN,
      localReader: {
        vaultStatus: async () => "unlocked" as const,
        listChats: async () => [],
        openChat: async () => [],
        listFiles: async () => [],
        listPlans: async () => ({ tasks: [], schedules: [schedule] }),
        listLibrary: async () => [],
        readLibraryFile: async () => new Uint8Array(),
      },
      cloudAdapter: { ...makeCloudAdapter().adapter, createSchedule },
      checkpointStorage: createMemoryStorage(),
    };
    await runLocalToCloudMigration(options);
    expect(paused).toBe(expected);
    await runLocalToCloudMigration({ ...options, resume: true });
    expect(paused).toBe(expected);
  });

  it("exposes createDefaultCloudMigrationAdapter with receipt and task hooks", () => {
    const adapter = createDefaultCloudMigrationAdapter();
    expect(typeof adapter.readVerificationReceipt).toBe("function");
    expect(typeof adapter.saveVerificationReceipt).toBe("function");
    expect(typeof adapter.createTask).toBe("function");
  });
});
