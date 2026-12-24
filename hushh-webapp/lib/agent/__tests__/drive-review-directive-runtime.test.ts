import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  driveReviewDetails,
  getDriveReviewDirectiveFromToolResult,
  runDriveReviewDirective,
} from "@/lib/agent/drive-review-directive-runtime";
import { ApiService } from "@/lib/services/api-service";

vi.mock("@/lib/services/api-service", () => ({
  ApiService: { apiFetch: vi.fn(), ownerPodRequest: vi.fn() },
}));

const reviewed = {
  type: "drive.execute_review",
  directiveId: `dir_${"a".repeat(32)}`,
  conversationId: "thread-1",
  action: "share",
  arguments: {
    fileId: "file_1",
    email: "chris@example.invalid",
    role: "writer",
    notify: true,
    message: "",
  },
  file: { title: "Budget", isFolder: false },
  summary: "Share “Budget”",
  confirmLabel: "Share",
};

const podId = "gdrv_AbCdEf0123456789_xyz";
const shareReceipt = {
  proposalId: podId,
  kind: "drive",
  result: { status: "ok", action: "share", shared: { role: "writer" } },
};
const trashReceipt = {
  proposalId: podId,
  kind: "drive",
  result: {
    status: "ok", action: "trash",
    file: { id: "file_1", title: "Budget", mimeType: "text/plain", viewUrl: null },
  },
};

describe("Drive review directive", () => {
  beforeEach(() => {
    vi.mocked(ApiService.apiFetch).mockReset();
    vi.mocked(ApiService.ownerPodRequest).mockReset();
  });

  it("confirms pod-issued gdrv_ Drive trash proposals via ownerPodRequest", async () => {
    vi.mocked(ApiService.ownerPodRequest).mockResolvedValue(
      Response.json(trashReceipt),
    );
    const podTrash = {
      ...reviewed,
      directiveId: podId,
      action: "trash",
      arguments: { fileId: "file_1" },
      summary: "Move “Budget” to trash",
      confirmLabel: "Move to trash",
    };
    const event = getDriveReviewDirectiveFromToolResult(
      "propose_drive_file_trash",
      {
        directive: {
          kind: "action",
          delegateAgentId: "agent_documents",
          payload: podTrash,
        },
      },
    );
    expect(event?.message).toBe("Move “Budget” to trash");
    const result = await runDriveReviewDirective(
      event!.directive,
      "HCT:test",
      "user-1",
    );
    expect(result.detail).toBe("Moved to trash in Google Drive.");
    expect(ApiService.ownerPodRequest).toHaveBeenCalledWith(
      "actions/gdrv_AbCdEf0123456789_xyz/confirm",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      },
    );
    expect(ApiService.apiFetch).not.toHaveBeenCalled();
  });

  it("confirms the reviewed share role from the Pod receipt", async () => {
    vi.mocked(ApiService.ownerPodRequest).mockResolvedValue(Response.json(shareReceipt));
    await expect(runDriveReviewDirective(
      { kind: "action", payload: { ...reviewed, directiveId: podId } }, "HCT:test", "user-1",
    )).resolves.toEqual({ detail: "Shared in Google Drive." });
    expect(ApiService.ownerPodRequest).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["empty", {}],
    ["another proposal", { ...shareReceipt, proposalId: podId + "2" }],
    ["another kind", { ...shareReceipt, kind: "calendar" }],
    ["another action", trashReceipt],
    ["failed", { ...shareReceipt, result: { ...shareReceipt.result, status: "failed" } }],
    ["no permission", { ...shareReceipt, result: { ...shareReceipt.result, shared: true } }],
    ["wrong role", { ...shareReceipt, result: { ...shareReceipt.result, shared: { role: "reader" } } }],
  ] as const)("withholds share success for %s without replay", async (_, body) => {
    vi.mocked(ApiService.ownerPodRequest).mockResolvedValue(Response.json(body));
    await expect(runDriveReviewDirective(
      { kind: "action", payload: { ...reviewed, directiveId: podId } }, "HCT:test", "user-1",
    )).rejects.toThrow(/couldn’t confirm/);
    expect(ApiService.ownerPodRequest).toHaveBeenCalledTimes(1);
    expect(ApiService.apiFetch).not.toHaveBeenCalled();
  });

  it.each(["wrong file", "missing file", "invalid JSON", "provider uncertainty", "lost response"])(
    "keeps trash uncertain for %s without replay", async scenario => {
      const request = vi.mocked(ApiService.ownerPodRequest);
      if (scenario === "lost response") request.mockRejectedValue(new Error("private transport detail"));
      else if (scenario === "invalid JSON") request.mockResolvedValue(new Response("broken"));
      else if (scenario === "provider uncertainty") request.mockResolvedValue(
        Response.json({ detail: { code: "DRIVE_OUTCOME_UNKNOWN" } }, { status: 502 }),
      );
      else request.mockResolvedValue(Response.json({
        ...trashReceipt,
        result: { ...trashReceipt.result, file: scenario === "wrong file" ? { id: "file_2" } : null },
      }));
      await expect(runDriveReviewDirective({
        kind: "action", payload: { ...reviewed, directiveId: podId, action: "trash", arguments: { fileId: "file_1" } },
      }, "HCT:test", "user-1")).rejects.toThrow(/couldn’t confirm/);
      expect(request).toHaveBeenCalledTimes(1);
      expect(ApiService.apiFetch).not.toHaveBeenCalled();
    },
  );

  it("reports an explicit Pod refusal without replay or Hub fallback", async () => {
    vi.mocked(ApiService.ownerPodRequest).mockResolvedValue(
      Response.json({ detail: { code: "DRIVE_ACTION_REFUSED" } }, { status: 409 }),
    );
    await expect(runDriveReviewDirective(
      { kind: "action", payload: { ...reviewed, directiveId: podId } }, "HCT:test", "user-1",
    )).rejects.toThrow("Unable to apply the Drive change.");
    expect(ApiService.ownerPodRequest).toHaveBeenCalledTimes(1);
    expect(ApiService.apiFetch).not.toHaveBeenCalled();
  });

  it("sends exactly the reviewed Drive call after an explicit confirmation", async () => {
    vi.mocked(ApiService.apiFetch).mockResolvedValue(
      Response.json(shareReceipt.result),
    );
    const event = getDriveReviewDirectiveFromToolResult(
      "propose_drive_file_share",
      JSON.stringify({
        directive: {
          kind: "action",
          delegateAgentId: "agent_documents",
          payload: reviewed,
        },
      }),
    );
    expect(event?.message).toBe(reviewed.summary);
    // The address and role the owner approves come from the validated
    // arguments, each on its own line, never from the summary sentence.
    expect(driveReviewDetails(event!.directive.payload)).toEqual([
      { label: "File", value: "Budget" },
      { label: "Share with", value: "chris@example.invalid" },
      { label: "Access", value: "Editor" },
      { label: "Google email", value: "Sent to them" },
    ]);

    const result = await runDriveReviewDirective(
      event!.directive,
      "HCT:test",
      "user-1",
    );

    expect(result.detail).toBe("Shared in Google Drive.");
    const [path, init] = vi.mocked(ApiService.apiFetch).mock.calls[0]!;
    expect(path).toBe("/api/one/drive/reviewed-actions/execute");
    expect(init?.authRefreshRetry).toBe("never");
    expect(JSON.parse(String(init?.body))).toEqual({
      user_id: "user-1",
      conversation_id: "thread-1",
      directive_id: reviewed.directiveId,
      action: "share",
      arguments: reviewed.arguments,
      confirmed: true,
    });
  });

  it("accepts the flat Hub trash receipt for the reviewed file", async () => {
    vi.mocked(ApiService.apiFetch).mockResolvedValue(Response.json(trashReceipt.result));
    await expect(runDriveReviewDirective({
      kind: "action",
      payload: { ...reviewed, action: "trash", arguments: { fileId: "file_1" } },
    }, "HCT:test", "user-1")).resolves.toEqual({ detail: "Moved to trash in Google Drive." });
    expect(ApiService.apiFetch).toHaveBeenCalledTimes(1);
    expect(ApiService.ownerPodRequest).not.toHaveBeenCalled();
  });

  it.each([
    ["empty", {}],
    ["Pod envelope", shareReceipt],
    ["different action", trashReceipt.result],
    ["failed status", { ...shareReceipt.result, status: "failed" }],
    ["different role", { ...shareReceipt.result, shared: { role: "reader" } }],
  ] as const)("withholds Hub share success for %s", async (_, body) => {
    vi.mocked(ApiService.apiFetch).mockResolvedValue(Response.json(body));
    await expect(runDriveReviewDirective(
      { kind: "action", payload: reviewed }, "HCT:test", "user-1",
    )).rejects.toThrow(/couldn’t confirm/);
    expect(ApiService.apiFetch).toHaveBeenCalledTimes(1);
    expect(ApiService.ownerPodRequest).not.toHaveBeenCalled();
  });

  it.each(["wrong file", "unreadable", "unknown outcome", "lost response"])(
    "does not replay an uncertain Hub trash request for %s", async scenario => {
      const request = vi.mocked(ApiService.apiFetch);
      if (scenario === "lost response") request.mockRejectedValue(new Error("private detail"));
      else if (scenario === "unreadable") request.mockResolvedValue(new Response("broken"));
      else if (scenario === "unknown outcome") request.mockResolvedValue(
        Response.json({ detail: "Drive did not confirm the change." }, { status: 502 }),
      );
      else request.mockResolvedValue(Response.json({ ...trashReceipt.result, file: { id: "file_2" } }));
      await expect(runDriveReviewDirective({
        kind: "action",
        payload: { ...reviewed, action: "trash", arguments: { fileId: "file_1" } },
      }, "HCT:test", "user-1")).rejects.toThrow(/couldn’t confirm/);
      expect(request).toHaveBeenCalledTimes(1);
      expect(ApiService.ownerPodRequest).not.toHaveBeenCalled();
    },
  );

  it("preserves an explicit Hub refusal without automatic auth retry", async () => {
    vi.mocked(ApiService.apiFetch).mockResolvedValue(Response.json(
      { detail: "Reconnect Google Drive, then ask One again." }, { status: 401 },
    ));
    await expect(runDriveReviewDirective(
      { kind: "action", payload: reviewed }, "HCT:test", "user-1",
    )).rejects.toThrow("Reconnect Google Drive, then ask One again.");
    expect(ApiService.apiFetch).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ApiService.apiFetch).mock.calls[0]?.[1]?.authRefreshRetry).toBe("never");
  });

  it("refuses anything that is not a server-issued Drive review", async () => {
    for (const payload of [
      { ...reviewed, type: "calendar.execute_proposal" },
      { ...reviewed, directiveId: "dir_forged" },
      { ...reviewed, action: "delete" },
    ]) {
      expect(
        getDriveReviewDirectiveFromToolResult("propose_drive_file_share", {
          directive: { delegateAgentId: "agent_documents", payload },
        }),
      ).toBeNull();
      await expect(
        runDriveReviewDirective(
          { kind: "action", payload },
          "HCT:test",
          "user-1",
        ),
      ).rejects.toThrow("Drive confirmation is invalid");
    }
    // A well-formed review copied into another tool's result opens nothing.
    for (const toolName of [
      "read_workspace_tool",
      "mcp_" + "0".repeat(40),
      undefined,
    ]) {
      expect(
        getDriveReviewDirectiveFromToolResult(toolName, {
          directive: { delegateAgentId: "agent_documents", payload: reviewed },
        }),
      ).toBeNull();
    }
    expect(ApiService.apiFetch).not.toHaveBeenCalled();
  });
});
