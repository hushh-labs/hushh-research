import { describe, expect, it } from "vitest";

import { followupSend, mailboxTasks, type FollowupSend } from "@/lib/mail/mail-followup-model";

const run = (state: string, last_run: Record<string, unknown> | null = null) =>
  followupSend({ state, next_run_at: 1000, last_run } as never);

describe("the state of an approved send", () => {
  it("is sending until the pod has run it", () => {
    for (const state of ["pending_delivery", "scheduled", "running"]) expect(run(state)).toEqual({ kind: "sending", at: 1000 });
  });
  it("is sent only when an email actually went out", () => {
    expect(run("completed", { started_at: 1000, finished_at: 1004, sent_source: "ms1.x" })).toEqual({ kind: "sent", at: 1004 });
    expect(run("completed", { started_at: 1000, finished_at: 1004 })?.kind).toBe("failed");
  });
  it("is failed when the pod needs the owner, and stopped when it was cancelled", () => {
    expect(run("needs_review", { started_at: 1000, finished_at: 1001 })).toEqual({ kind: "failed", at: 1001 });
    expect(run("paused")?.kind).toBe("failed");
    expect(run("cancelled")?.kind).toBe("stopped");
  });
  it("says nothing without a schedule", () => {
    expect(followupSend(undefined)).toBeUndefined();
  });
});

describe("the board columns", () => {
  const box = { account: "a", connection: "c", address: "o@example.test" };
  const task = (scheduleId?: string, over: Record<string, unknown> = {}) => ({
    id: "t", title: "T", status: "pending", sourceAgent: "gmail", revision: 1,
    mailFollowup: { account: "a", connection: "c", waiting_on: "participant", draft: { to: "x@example.test", subject: "s", body: "b" }, scheduleId, ...over },
  }) as never;
  const id = `schedule_${"b".repeat(32)}`;
  const column = (t: never, send?: FollowupSend) => mailboxTasks([t], [box], send ? new Map([[id, send]]) : undefined)[0]?.column;

  it("keeps a saved draft with the owner until a send is approved", () => {
    expect(column(task())).toBe("To Do");
  });
  it("moves an approved send, waiting or sent, to In Progress", () => {
    expect(column(task(id), { kind: "sending", at: 1 })).toBe("In Progress");
    expect(column(task(id), { kind: "sent", at: 1 })).toBe("In Progress");
  });
  it("returns a failed or stopped send to the owner", () => {
    expect(column(task(id), { kind: "failed", at: 1 })).toBe("To Do");
    expect(column(task(id), { kind: "stopped", at: 1 })).toBe("To Do");
  });
  it("leaves a finished task in Done whatever its send did", () => {
    expect(column(task(id, {}), { kind: "sending", at: 1 })).toBe("In Progress");
    const done = { ...(task(id) as object), status: "done" } as never;
    expect(column(done, { kind: "sent", at: 1 })).toBe("Done");
  });
});
