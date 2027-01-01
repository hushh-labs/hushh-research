// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const authMock = vi.hoisted(() => ({
  currentUser: null as { uid: string } | null,
}));

vi.mock("@/lib/services/auth-service", () => ({
  AuthService: {
    getCurrentUser: () => authMock.currentUser,
    getIdToken: vi.fn(async () => "tok_test"),
  },
}));

vi.mock("@/lib/services/local-transport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/services/local-transport")>();
  return {
    ...actual,
    isLocalSession: () => true,
  };
});

import { ApiService } from "@/lib/services/api-service";
import { TodoListPkmService } from "@/lib/services/todo-list-pkm-service";
import * as todoService from "@/lib/services/todo-list-pkm-service";
import * as coreFiles from "@/lib/pkm/agent-core-markdown-files";
import { createDefaultCloudMigrationAdapter } from "@/lib/desktop/local-to-cloud-migration";

describe("Bug 1/3/6 targeted integration checks", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    authMock.currentUser = { uid: "user_1" };
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("blocks normal local-workspace apiFetch with 501 and allows explicit signed-in bypass", async () => {
    const blocked = await ApiService.apiFetch("/api/one/personal-agent/status", {
      method: "GET",
    });
    expect(blocked.status).toBe(501);
    expect(await blocked.json()).toEqual({ code: "not_available_locally" });
    expect(globalThis.fetch).not.toHaveBeenCalled();

    const allowed = await ApiService.apiFetch("/api/one/personal-agent/status", {
      method: "GET",
      allowCloudDuringLocalWorkspace: true,
    });
    expect(allowed.status).toBe(200);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);

    // Must still fail closed with 501 when signed out even if caller sets the flag.
    authMock.currentUser = null;
    const signedOutBlocked = await ApiService.apiFetch("/api/one/personal-agent/status", {
      method: "GET",
      allowCloudDuringLocalWorkspace: true,
    });
    expect(signedOutBlocked.status).toBe(501);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it("forwards privacyLevel and allowCloudDuringLocalWorkspace in saveCoreFile", async () => {
    const saveSpy = vi
      .spyOn(coreFiles, "saveCoreAgentMarkdownFile")
      .mockResolvedValue({ success: true });
    const adapter = createDefaultCloudMigrationAdapter();
    const res = await adapter.saveCoreFile({
      ownerId: "user_1",
      cloudVaultKey: "a".repeat(64),
      vaultOwnerToken: "tok_1",
      docId: "memory.md",
      markdown: "- Likes tea",
      expectedStoredMarkdown: "",
      expectedPersisted: false,
      privacyLevel: "private",
      assertCurrent: () => undefined,
    });
    expect(res.saved).toBe(true);
    expect(saveSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        docId: "memory.md",
        privacyLevel: "private",
        allowCloudDuringLocalWorkspace: true,
      }),
    );
  });

  it("persists completed status when migrating a finished local task", async () => {
    const createdTask = {
      id: "local_mig_abc",
      title: "Pay rent",
      type: "automatic" as const,
      date: null,
      time: null,
      status: "pending" as const,
      sourceAgent: "agent" as const,
      sourceId: "local_desktop:t-1",
      link: null,
      notes: "Completed on this computer.",
      createdAt: "2026-12-20T10:00:00.000Z",
      updatedAt: "2026-12-20T10:00:00.000Z",
      completedAt: null,
      deletedAt: null,
    };
    const createSpy = vi
      .spyOn(todoService, "createTodo")
      .mockResolvedValue({
        task: createdTask,
        result: { success: true } as Awaited<ReturnType<typeof todoService.createTodo>>["result"],
      });
    const setStatusSpy = vi
      .spyOn(TodoListPkmService, "setStatus")
      .mockResolvedValue({ success: true } as Awaited<ReturnType<typeof TodoListPkmService.setStatus>>);

    const adapter = createDefaultCloudMigrationAdapter();
    const res = await adapter.createTask({
      ownerId: "user_1",
      cloudVaultKey: "a".repeat(64),
      vaultOwnerToken: "tok_1",
      taskId: "local_mig_abc",
      sourceId: "local_desktop:t-1",
      task: { id: "t-1", title: "Pay rent", dueAt: "", completed: true },
      assertCurrent: () => undefined,
    });
    expect(res.saved).toBe(true);
    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({ id: "local_mig_abc" }),
      expect.objectContaining({ allowCloudDuringLocalWorkspace: true }),
    );
    expect(setStatusSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        task: createdTask,
        status: "done",
        allowCloudDuringLocalWorkspace: true,
      }),
    );
  });
});
