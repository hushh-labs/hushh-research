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
});
