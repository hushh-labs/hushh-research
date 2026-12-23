import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import type { ScheduledTask, ScheduledTasksStatus } from "@/lib/services/pod-scheduled-tasks";

const state = vi.hoisted(() => ({ generation: 1, epoch: 1, token: "vault-a", status: vi.fn() }));
vi.mock("@/lib/auth/session-owner", () => ({ getAuthSessionGeneration: () => state.generation }));
vi.mock("@/lib/vault/session-epoch", () => ({ snapshotVaultSessionEpoch: () => state.epoch,
  isVaultSessionEpochCurrent: (epoch: number) => epoch === state.epoch }));
vi.mock("@/lib/services/pod-scheduled-tasks", () => ({ areScheduledTasksAvailable: () => true,
  PodScheduledTasksClient: class { status(signal: AbortSignal) { return state.status(signal); } } }));
import { scheduledFailures, useFeedScheduledFailures } from "@/lib/feed/use-feed-scheduled-failures";

const task = (runState = "failed", completed = true) => ({ id: `schedule_${"a".repeat(32)}`,
  title: "Prepare meeting notes", state: "needs_review", last_run: { id: "b".repeat(32),
    state: runState, started_at: 1798020000, ...(completed ? { finished_at: 1798020030 } : {}) } } as ScheduledTask);
const status = (tasks: ScheduledTask[]): ScheduledTasksStatus => ({ available: true, tasks,
  code: null, templates: [], authorization_limit_at: null });
beforeEach(() => { state.generation = 1; state.epoch = 1; state.token = "vault-a"; state.status.mockReset();
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible"); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

it("shows real failure/review/uncertain receipts while healthy runs remain quiet", () => {
  expect(scheduledFailures([task()])[0]).toMatchObject({ at: 1798020030000,
    href: `/one/tasks?scheduled=schedule_${"a".repeat(32)}&occurrence=${"b".repeat(32)}` });
  expect(scheduledFailures([task("outcome_uncertain", false)])[0]?.description).toContain("uncertain");
  expect(scheduledFailures([task("needs_review", false)])[0]?.at).toBe(1798020000000);
  expect(scheduledFailures([task("running"), task("completed"), task("cancelled")])).toEqual([]);
  expect(scheduledFailures([task(), task()])).toHaveLength(1);
  expect(scheduledFailures([{ ...task(), state: "cancelled" }])).toEqual([]);
});

it("does not read private schedules while locked or without an owner", () => {
  const view = renderHook(() => useFeedScheduledFailures({ owner: null, vaultOwnerToken: null,
    getVaultOwnerToken: () => null, enabled: true }));
  expect(state.status).not.toHaveBeenCalled(); expect(view.result.current).toEqual([]); view.unmount();
});

it("aborts an old owner and rejects late private results after owner/vault retirement", async () => {
  let finishOld!: (value: ScheduledTasksStatus) => void;
  let oldSignal!: AbortSignal;
  state.status.mockImplementationOnce((signal: AbortSignal) => { oldSignal = signal;
    return new Promise(resolve => { finishOld = resolve; }); }).mockResolvedValue(status([]));
  const readToken = () => state.token;
  const view = renderHook(({ owner, token }) => useFeedScheduledFailures({ owner, vaultOwnerToken: token,
    getVaultOwnerToken: readToken, enabled: true }), { initialProps: { owner: "a", token: "vault-a" } });
  await waitFor(() => expect(state.status).toHaveBeenCalledTimes(1));
  state.generation++; state.epoch++; state.token = "vault-b";
  view.rerender({ owner: "b", token: "vault-b" });
  expect(oldSignal.aborted).toBe(true); expect(view.result.current).toEqual([]);
  await act(async () => finishOld(status([task()])));
  expect(view.result.current).toEqual([]); view.unmount();
});
