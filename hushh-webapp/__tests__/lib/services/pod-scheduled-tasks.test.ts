/**
 * When the owner's pod refuses a schedule request, the caller must see the pod's own reason and the
 * schedule it names. A refusal used to surface as a browser transport code, which hid why.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ admission: vi.fn(), pod: vi.fn(), environment: vi.fn() }));
vi.mock("@/lib/services/api-service", () => ({
  ApiService: { getComputerUseAdmission: api.admission, ownerPodRequest: api.pod },
}));
vi.mock("@/lib/app-env", () => ({ resolveAppEnvironment: api.environment }));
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
  api.environment.mockReturnValue("uat");
  api.admission.mockReset().mockResolvedValue({ ownerId: "owner", podId: "pod-1" });
  api.pod.mockReset();
});

it("waits for the cold Dev status read before confirming a schedule once", async () => {
  api.environment.mockReturnValue("development");
  vi.useFakeTimers();
  try {
    const runAt = 1_800_000_000;
    const expiresAt = runAt + 86_400;
    const client = new PodScheduledTasksClient("owner");
    const controller = new AbortController();
    api.pod.mockImplementationOnce(async (_path, options) => {
      // Dev returned a successful cold status response after 76.45 seconds.
      await new Promise(resolve => setTimeout(resolve, 77_000));
      if (options.signal.aborted || (options.timeoutMs ?? 60_000) <= 77_000) {
        throw new Error("Status expired before confirmation");
      }
      return answer(200, {
        available: true, code: null, authorization_limit_at: expiresAt,
        templates: ["agent_one.execute_task.v1"], tasks: [],
      });
    });
    const status = expect(client.status(controller.signal)).resolves.toMatchObject({ available: true });
    await vi.advanceTimersByTimeAsync(77_000);
    await status;
    api.pod.mockImplementationOnce(async (_path, options) => {
      // The sandbox accepted this request after both the client and fetch deadlines.
      await new Promise(resolve => setTimeout(resolve, 63_000));
      if (options.signal.aborted || (options.timeoutMs ?? 60_000) <= 63_000) {
        throw new Error("Request expired before acknowledgment");
      }
      return answer(200, {
        id: SCHEDULE, title: "Desk reset", capability: "agent_one.execute_task.v1",
        revision: 1, state: "scheduled", repeat: "once", timezone: "UTC",
        next_run_at: runAt, authorization_expires_at: expiresAt, last_run: null,
      });
    });
    const outcome = client.scheduleOne({
      title: "Desk reset", goal: "Prepare a checklist.", runAt, expiresAt,
      requestId: "desk-reset", timezone: "UTC",
    }, controller.signal);
    const saved = expect(outcome).resolves.toMatchObject({ id: SCHEDULE, state: "scheduled" });
    await vi.advanceTimersByTimeAsync(63_000);
    await saved;
    expect(api.pod.mock.calls.map(([, request]) => request.method)).toEqual(["GET", "POST"]);
  } finally {
    vi.useRealTimers();
  }
});

it("reads the same saved result once more after a transient Dev storage failure", async () => {
  api.environment.mockReturnValue("development");
  const completed = {
    id: SCHEDULE, title: "Desk reset", capability: "agent_one.execute_task.v1",
    state: "completed" as const, revision: 3, repeat: "once" as const, timezone: "UTC",
    next_run_at: 1_800_000_000, authorization_expires_at: 1_800_086_400,
    last_run: { id: "b".repeat(32), state: "completed" as const, started_at: 1_800_000_000 },
  };
  const result = { outcome: "completed", summary: "a".repeat(1999) + "📌" };
  api.pod.mockResolvedValueOnce(answer(500, "Internal Server Error"))
    .mockResolvedValueOnce(answer(200, { result }));
  const client = new PodScheduledTasksClient("owner");
  const signal = new AbortController().signal;
  await expect(client.readRunResult(completed, signal)).resolves.toEqual(result);
  const path = `tasks?result_for=${SCHEDULE}&occurrence_id=${completed.last_run.id}`;
  expect(api.pod.mock.calls.map(([url, init]) => [url, init.method])).toEqual([[path, "GET"], [path, "GET"]]);

  api.pod.mockResolvedValueOnce(answer(403, { detail: { code: "SCHEDULE_GRANT_REFUSED" } }));
  await expect(client.readRunResult(completed, signal)).rejects.toMatchObject({ code: "SCHEDULE_GRANT_REFUSED" });
  expect(api.pod).toHaveBeenCalledTimes(3);
  api.pod.mockResolvedValueOnce(answer(200, { result: { ...result, summary: result.summary + "!" } }));
  await expect(client.readRunResult(completed, signal)).rejects.toThrow("SCHEDULE_RESPONSE_REFUSED");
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

  it.each([
    { environment: "uat", mail: false, accepted: true },
    { environment: "development", mail: false, accepted: true },
    { environment: "development", mail: true, accepted: true },
    { environment: "uat", mail: true, accepted: false },
  ])("continues only eligible first-party actions on $environment (mail=$mail)", async ({ environment, mail, accepted }) => {
    api.environment.mockReturnValue(environment);
    const occurrenceId = "b".repeat(32);
    const pendingHandle = `one_secret_ref:${"C".repeat(32)}`;
    const proposalId = `${mail ? "gmod" : "gcal"}_${"d".repeat(24)}`;
    const connectorId = mail ? "gmail" : "google_calendar";
    const toolName = mail ? "propose_scheduled_gmail_send" : "propose_calendar_event";
    const connectorLabel = mail ? "Gmail" : "Calendar";
    const args = mail
      ? { to: ["reader@example.invalid"], subject: "Agenda", body: "Review the agenda." }
      : { title: "Design Partner Sync", startAt: "2026-12-12T17:00:00Z" };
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
            connectorId,
            toolName,
            connectorLabel,
            toolLabel: mail ? "Send email" : "Schedule meeting",
            expiresAt: "2027-01-01T00:00:00Z",
            arguments: args,
            receipt,
            podActionReview: {
              kind: "pod_action_review_v1",
              ownerId: "owner",
              hushhId: "pod-1",
              podKeyId: "key-1",
              environment: environment === "development" ? "dev" : "uat",
              epoch: 2,
              conversationId: `scheduled_${occurrenceId}`,
              connectorId,
              toolName,
              callId: "call_1",
              proposalId,
              proposalKind: mail ? "gmail_mailbox" : "calendar",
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
    const pending = client.reviewParkedRun(parkedTask, controller.signal);
    if (!accepted) {
      await expect(pending).rejects.toThrow("SCHEDULE_RESPONSE_REFUSED");
      expect(api.pod).toHaveBeenCalledTimes(1);
      return;
    }
    const review = await pending;
    expect(review.preview.kind).toBe("pod_action_review");
    if (review.preview.kind !== "pod_action_review") throw new Error("expected pod_action_review");
    expect(review.preview.proposalId).toBe(proposalId);
    expect(review.preview.connectorLabel).toBe(connectorLabel);
    expect(review.preview.arguments).toEqual(args);
    expect(api.pod).toHaveBeenCalledTimes(1);

    const updated = await client.continueParkedRun(
      review,
      {
        proposalId,
        pendingHandle,
        connectorId,
        toolName,
        receipt,
      },
      controller.signal,
    );
    expect(updated.last_run?.id).toBe(occurrenceId);
    expect(updated.state).toBe("scheduled");
    expect(updated.revision).toBe(5);
    expect(api.pod).toHaveBeenCalledTimes(2);
    for (const [, request] of api.pod.mock.calls) {
      if (environment === "development") {
        expect(request.timeoutMs).toBeGreaterThan(187_000);
      } else {
        expect(request.timeoutMs).toBeUndefined();
      }
    }
  });
});

it("sends the owner's approval of a held schedule once and keeps only the display flag", async () => {
  const held = {
    id: SCHEDULE, title: "Weekly goal check", capability: "agent_one.execute_task.v1",
    revision: 3, state: "needs_review", approval_needed: true, repeat: "weekly", timezone: "UTC",
    next_run_at: 1_800_000_000, authorization_expires_at: 1_800_864_000, last_run: null,
  };
  const status = (task: unknown) => answer(200, {
    available: true, code: null, authorization_limit_at: 1_800_864_000,
    templates: ["agent_one.execute_task.v1"], tasks: [task],
  });
  const client = new PodScheduledTasksClient("owner");
  api.pod.mockResolvedValueOnce(status({ ...held, incarnation: "private" }));
  const [task] = (await client.status()).tasks;
  expect(task).toEqual(held);

  const { approval_needed: _held, ...approved } = held;
  api.pod.mockResolvedValueOnce(answer(200, { ...approved, revision: 5, state: "scheduled" }));
  const updated = await client.control(task!, "approve_again");
  expect(updated).not.toHaveProperty("approval_needed");
  expect(JSON.parse(api.pod.mock.calls[1]![1].body)).toEqual({
    schedule_id: SCHEDULE, revision: 3, operation: "approve_again", confirmed: true,
  });

  for (const [sent, shown] of [[" Gemini Helium ", "Gemini Helium"], ["x".repeat(129), undefined], [7, undefined]] as const) {
    api.pod.mockResolvedValueOnce(status({ ...held, approval_model: sent }));
    expect((await client.status()).tasks[0]!.approval_model).toBe(shown);
  }
  // The name matters only while the owner is being asked.
  api.pod.mockResolvedValueOnce(status({ ...held, approval_needed: undefined, approval_model: "Gemini Helium" }));
  expect((await client.status()).tasks[0]).not.toHaveProperty("approval_model");

  api.pod.mockResolvedValueOnce(status({ ...held, approval_needed: "yes" }));
  await expect(client.status()).rejects.toThrow("SCHEDULE_RESPONSE_REFUSED");
});
