/**
 * When the owner's pod refuses a schedule request, the caller must see the pod's own reason and the
 * schedule it names. A refusal used to surface as a browser transport code, which hid why.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ admission: vi.fn(), pod: vi.fn() }));
vi.mock("@/lib/services/api-service", () => ({
  ApiService: { getComputerUseAdmission: api.admission, ownerPodRequest: api.pod },
}));
vi.mock("@/lib/app-env", () => ({ resolveAppEnvironment: () => "uat" }));
vi.mock("@/lib/auth/session-owner", () => ({
  snapshotValidatedAuthSessionOwner: () => ({ userId: "owner" }),
  isValidatedAuthSessionOwnerCurrent: () => true,
}));
vi.mock("@/lib/vault/session-epoch", () => ({
  snapshotVaultSessionEpoch: () => 1,
  isVaultSessionEpochCurrent: () => true,
}));

import { PodScheduleError, PodScheduledTasksClient } from "@/lib/services/pod-scheduled-tasks";

const SCHEDULE = `schedule_${"a".repeat(32)}`;
const answer = (status: number, body: unknown) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
const refusedWith = async (response: Response) => {
  api.pod.mockResolvedValue(response);
  return new PodScheduledTasksClient("owner")
    .status()
    .then(() => undefined, (cause: unknown) => cause);
};

beforeEach(() => {
  api.admission.mockReset().mockResolvedValue({ ownerId: "owner", podId: "pod-1" });
  api.pod.mockReset();
});

describe("a refused schedule request", () => {
  it("carries the pod's reason and the schedule it names", async () => {
    const cause = await refusedWith(answer(409, { detail: { code: "SCHEDULE_REQUEST_CONFLICT", schedule_id: SCHEDULE } }));
    expect(cause).toBeInstanceOf(PodScheduleError);
    expect(cause).toMatchObject({ code: "SCHEDULE_REQUEST_CONFLICT", scheduleId: SCHEDULE, message: "SCHEDULE_REQUEST_CONFLICT" });
  });

  it("is never reported as a browser transport failure", async () => {
    const cause = await refusedWith(answer(503, { detail: { code: "SCHEDULE_MODEL_UNAVAILABLE" } }));
    expect(cause).toMatchObject({ code: "SCHEDULE_MODEL_UNAVAILABLE", scheduleId: undefined });
    expect((cause as Error).message).not.toContain("BROWSER_");
  });

  it("names no schedule that is not a schedule id", async () => {
    const cause = await refusedWith(answer(409, { detail: { code: "SCHEDULE_REQUEST_CONFLICT", schedule_id: "../other" } }));
    expect(cause).toMatchObject({ code: "SCHEDULE_REQUEST_CONFLICT", scheduleId: undefined });
  });

  it("uses the general code when the answer is not the pod's", async () => {
    for (const response of [answer(502, "<html>Bad gateway</html>"), answer(500, { detail: { code: "lower case" } }), answer(500, { detail: "text" })]) {
      expect(await refusedWith(response)).toMatchObject({ code: "SCHEDULE_REQUEST_FAILED" });
    }
  });

  it("reviews and continues a parked first-party pod action on Staging (uat) without Hub MCP confirmation", async () => {
    const occurrenceId = "b".repeat(32);
    const pendingHandle = `one_secret_ref:${"C".repeat(32)}`;
    const proposalId = `gcal_${"d".repeat(24)}`;
    const receipt = "R".repeat(43);
    const parkedTask = {
      id: SCHEDULE,
      title: "Morning Calendar Briefing",
      capability: "agent_one.execute_task.v1",
      revision: 3,
      state: "needs_review" as const,
      repeat: "daily" as const,
      timezone: "UTC",
      next_run_at: 1_800_000_000,
      review_available: true,
      authorization_expires_at: 1_800_086_400,
      last_run: { id: occurrenceId, state: "needs_review", started_at: 1_799_999_900 },
    };

    api.pod
      .mockResolvedValueOnce(
        answer(200, {
          revision: 4,
          confirmation_id: "confirm_1",
          review: {
            status: "review_required",
            reviewKind: "pod_action_v1",
            proposalId,
            pendingHandle,
            connectorId: "google_calendar",
            toolName: "propose_calendar_event",
            connectorLabel: "Calendar",
            toolLabel: "Schedule meeting",
            expiresAt: "2027-01-01T00:00:00Z",
            arguments: { title: "Design Partner Sync", startAt: "2026-12-12T17:00:00Z" },
            receipt,
            podActionReview: {
              kind: "pod_action_review_v1",
              ownerId: "owner",
              hushhId: "pod-1",
              podKeyId: "key-1",
              environment: "uat",
              epoch: 2,
              conversationId: `scheduled_${occurrenceId}`,
              connectorId: "google_calendar",
              toolName: "propose_calendar_event",
              callId: "call_1",
              proposalId,
              proposalKind: "calendar",
            },
          },
        }),
      )
      .mockResolvedValueOnce(
        answer(200, {
          ...parkedTask,
          revision: 5,
          state: "scheduled",
          review_available: false,
          last_run: { id: occurrenceId, state: "completed", started_at: 1_799_999_900, finished_at: 1_799_999_950 },
        }),
      );

    const client = new PodScheduledTasksClient("owner");
    const controller = new AbortController();
    const review = await client.reviewParkedRun(parkedTask, controller.signal);
    expect(review.preview.kind).toBe("pod_action_review");
    if (review.preview.kind !== "pod_action_review") throw new Error("expected pod_action_review");
    expect(review.preview.proposalId).toBe(proposalId);
    expect(review.preview.connectorLabel).toBe("Calendar");

    const updated = await client.continueParkedRun(
      review,
      {
        proposalId,
        pendingHandle,
        connectorId: "google_calendar",
        toolName: "propose_calendar_event",
        receipt,
      },
      controller.signal,
    );
    expect(updated.state).toBe("scheduled");
    expect(updated.revision).toBe(5);
    expect(api.pod).toHaveBeenCalledTimes(2);
  });
});
