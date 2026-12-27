import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { beforeEach, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({ ownerId: "alice", generation: 1 }));
const request = vi.hoisted(() => vi.fn());
vi.mock("@/lib/services/api-service", () => ({ ApiService: { ownerPodRequest: request } }));
vi.mock("@/lib/auth/session-owner", () => ({
  snapshotValidatedAuthSessionPrincipal: () => ({ ...session }),
}));
vi.mock("@/lib/auth/firebase-session-owner", () => ({
  isFirebaseSessionOwnerCurrent: (p: typeof session) =>
    p.ownerId === session.ownerId && p.generation === session.generation,
}));
vi.mock("@/lib/services/private-agent-specialist-chat", () => ({
  ownerContentIsPrivate: async () => true,
}));
vi.mock("@/lib/services/todo-list-pkm-service", () => ({
  readTodoListState: (domain: { _private: { tasks?: unknown[] } }) => ({ tasks: domain._private.tasks ?? [] }),
}));

import {
  buildPodGoalsPlanPayload,
  resetPodGoalsPlanSyncCacheForTests,
  syncGoalsPlanToPodCustody,
} from "@/lib/services/pod-goals-plan-sync";

const goalInput = (revision: number) => ({
  userId: session.ownerId,
  domainData: { _private: { goals: { schemaVersion: 1, items: [{
    id: "g", title: "Run", outcome: "Finish", category: null, taskIds: [],
    revision, status: "active", createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z", completedAt: null, deletedAt: null,
  }] } } },
});

const sync = (revision: number) => syncGoalsPlanToPodCustody(goalInput(revision));

beforeEach(() => {
  resetPodGoalsPlanSyncCacheForTests();
  session.ownerId = "alice";
  session.generation++;
  request.mockReset();
});

it("bounds a held 20-edit burst to the active and newest saves", async () => {
  const revisions: number[] = [];
  let stored = { planRevision: "0", goals: [], tasks: [] };
  let finish!: () => void;
  const held = new Promise<void>(resolve => { finish = resolve; });
  request.mockImplementation(async (_path, init) => {
    if (init.method === "GET") return Response.json(stored);
    const rev = JSON.parse(init.body).goals[0].revision;
    revisions.push(rev);
    if (rev === 1) await held;
    stored = { ...JSON.parse(init.body), planRevision: String(rev) };
    return Response.json({ planRevision: String(rev), updated: true });
  });
  const first = sync(1);
  await vi.waitFor(() => expect(revisions).toEqual([1]));
  const rest = Array.from({ length: 19 }, (_, i) => sync(i + 2));
  await Promise.resolve();
  await Promise.resolve();
  expect(revisions).toEqual([1]);
  finish();
  expect(await first).toBe(true);
  expect((await Promise.all(rest)).filter(Boolean)).toHaveLength(1);
  expect(await sync(20)).toBe(true);
  expect(revisions).toEqual([1, 20]);
});

it("discards a retired session's pending plan and late acknowledgement", async () => {
  let finish!: () => void;
  const held = new Promise<void>(resolve => { finish = resolve; });
  const puts: number[] = [];
  request.mockImplementation(async (_path, init) => {
    if (init.method === "GET") return Response.json({ planRevision: "0", goals: [], tasks: [] });
    puts.push(JSON.parse(init.body).goals[0].revision);
    await held;
    return Response.json({ planRevision: "1", updated: true });
  });
  const first = sync(1);
  await vi.waitFor(() => expect(puts).toEqual([1]));
  const pending = sync(2);
  session.generation++;
  finish();
  expect(await Promise.all([first, pending])).toEqual([false, false]);
  expect(await sync(1)).toBe(true);
  expect(puts).toEqual([1, 1]);
});

it("reconciles a timeout after commit and uses the verified revision for the next save", async () => {
  let stored = { planRevision: "0", goals: [], tasks: [] };
  const bases: string[] = [];
  request.mockImplementation(async (_path, init) => {
    if (init.method === "GET") return Response.json(stored);
    const body = JSON.parse(init.body);
    bases.push(body.expected_plan_revision);
    stored = { planRevision: String(bases.length), goals: body.goals, tasks: body.tasks };
    if (bases.length === 1) throw new DOMException("Timeout", "TimeoutError");
    return Response.json({ updated: true, planRevision: stored.planRevision });
  });
  expect(await sync(1)).toBe(true);
  expect(await sync(1)).toBe(true);
  expect(await sync(2)).toBe(true);
  expect(bases).toEqual(["0", "1"]);
});

it("does not rebase queued saves over a conflicting clear", async () => {
  let version = "before";
  const previous = buildPodGoalsPlanPayload(goalInput(1).domainData)!;
  const bases: string[] = [];
  request.mockImplementation(async (_path, init) => {
    if (init.method === "GET") return Response.json({
      planRevision: version, goals: version === "before" ? previous.goals : [], tasks: [],
    });
    bases.push(JSON.parse(init.body).expected_plan_revision);
    version = "cleared";
    return new Response(null, { status: 409 });
  });
  expect(await Promise.all([sync(2), sync(3)])).toEqual([false, false]);
  expect(await sync(3)).toBe(false);
  advanceVaultSessionEpoch();
  expect(await sync(3)).toBe(false);
  expect(bases).toEqual(["before"]);
});

it("retries an uncommitted timeout without accepting the failed fingerprint", async () => {
  let puts = 0;
  request.mockImplementation(async (_path, init) => {
    if (init.method === "GET") return Response.json({ planRevision: "0", goals: [], tasks: [] });
    if (++puts === 1) throw new DOMException("Timeout", "TimeoutError");
    return Response.json({ updated: true, planRevision: "1" });
  });
  expect(await sync(1)).toBe(false);
  expect(await sync(1)).toBe(true);
  expect(puts).toBe(2);
});

it.each(["goal", "task"])("does not let a delayed %s retry displace a queued deletion", async (kind) => {
  const send = (revision: number, deleted = false) => {
    const item = {
      id: "item", title: "Follow up", outcome: "Reply", category: null, taskIds: [],
      revision, status: deleted ? "deleted" : kind === "task" ? "pending" : "active",
      createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
      completedAt: null, deletedAt: deleted ? "2026-01-01T00:00:00Z" : null,
    };
    return syncGoalsPlanToPodCustody({
      userId: session.ownerId,
      domainData: { _private: kind === "goal"
        ? { goals: { schemaVersion: 1, items: [item] } }
        : { tasks: [item] } },
    });
  };
  const puts: number[] = [];
  let finish!: () => void;
  const held = new Promise<void>(resolve => { finish = resolve; });
  request.mockImplementation(async (_path, init) => {
    if (init.method === "GET") return Response.json({ planRevision: "0", goals: [], tasks: [] });
    const { goals, tasks } = JSON.parse(init.body);
    puts.push(goals.length + tasks.length);
    await held;
    return Response.json({ updated: true, planRevision: String(puts.length) });
  });
  const first = send(1);
  await vi.waitFor(() => expect(puts).toEqual([1]));
  const deletion = send(3, true);
  const retry = send(2);
  finish();
  expect(await Promise.all([first, deletion, retry])).toEqual([true, true, false]);
  expect(await send(2)).toBe(false);
  expect(puts).toEqual([1, 0]);
});

it("rechecks the acknowledged plan and refuses to overwrite another device's clear", async () => {
  let stored = { planRevision: "0", goals: [], tasks: [] };
  let puts = 0;
  request.mockImplementation(async (_path, init) => {
    if (init.method === "GET") return Response.json(stored);
    puts++;
    stored = { ...JSON.parse(init.body), planRevision: "saved" };
    return Response.json({ updated: true, planRevision: "saved" });
  });
  expect(await sync(1)).toBe(true);
  stored = { planRevision: "cleared", goals: [], tasks: [] };
  expect(await sync(1)).toBe(false);
  expect(await sync(2)).toBe(false);
  expect(puts).toBe(1);
});

it("rejects a matching readback when the vault epoch changes during verification", async () => {
  let stored = { planRevision: "0", goals: [], tasks: [] };
  request.mockImplementation(async (_path, init) => {
    if (init.method === "GET") {
      if (stored.planRevision === "saved") advanceVaultSessionEpoch();
      return Response.json(stored);
    }
    stored = { ...JSON.parse(init.body), planRevision: "saved" };
    return Response.json({ updated: true, planRevision: "saved" });
  });
  expect(await sync(1)).toBe(true);
  expect(await sync(1)).toBe(false);
});

it("resumes conditional edits only after local state matches the remote plan", async () => {
  const bases: string[] = [];
  let stored = { planRevision: "initial", ...buildPodGoalsPlanPayload(goalInput(1).domainData)! };
  request.mockImplementation(async (_path, init) => {
    if (init.method === "GET") return Response.json(stored);
    const body = JSON.parse(init.body);
    bases.push(body.expected_plan_revision);
    if (bases.length === 1) {
      stored = { ...body, planRevision: "remote", goals: [{ ...body.goals[0], revision: 4 }] };
      return new Response(null, { status: 409 });
    }
    return Response.json({ updated: true, planRevision: "saved" });
  });
  expect(await sync(2)).toBe(false);
  expect(await sync(3)).toBe(false);
  expect(await sync(4)).toBe(true);
  expect(await sync(5)).toBe(true);
  expect(bases).toEqual(["initial", "remote"]);
});

it.each(["goal", "task"])("does not reimport a stale %s after a cold restart and remote clear", async kind => {
  const cleared = "c".repeat(64);
  const writes: string[] = [];
  let stored = { planRevision: "0", recordedAtMs: 0, goals: [], tasks: [] };
  request.mockImplementation(async (_path, init) => {
    if (init.method === "GET") return Response.json(stored);
    const body = JSON.parse(init.body);
    writes.push(body.expected_plan_revision);
    stored = { ...body, planRevision: "a".repeat(64), recordedAtMs: 10 };
    return Response.json({ updated: true, planRevision: stored.planRevision });
  });
  const stale = () => kind === "goal" ? sync(1) : syncGoalsPlanToPodCustody({
    userId: session.ownerId,
    domainData: { _private: { tasks: [{ id: "t", title: "Call", status: "pending", revision: 1 }] } },
  });
  expect(await stale()).toBe(true);
  stored = { planRevision: cleared, recordedAtMs: 20, goals: [], tasks: [] };
  resetPodGoalsPlanSyncCacheForTests();
  expect(await Promise.all([stale(), stale()])).toEqual([false, false]);
  expect(await stale()).toBe(false);
  expect(writes).toEqual(["0"]);

  // Once local storage also reflects the clear, a new edit may use that exact base.
  expect(await syncGoalsPlanToPodCustody({
    userId: session.ownerId, domainData: { _private: { tasks: [] } },
  })).toBe(true);
  expect(await sync(2)).toBe(true);
  expect(writes).toEqual(["0", cleared]);
});

it.each([0, 20])("distinguishes a legacy first import from a prior empty plan recorded at %i", async recordedAtMs => {
  const writes: unknown[] = [];
  request.mockImplementation(async (_path, init) => {
    if (init.method === "GET") return Response.json({ recordedAtMs, goals: [], tasks: [] });
    writes.push(JSON.parse(init.body));
    return Response.json({ updated: true });
  });
  expect(await sync(1)).toBe(recordedAtMs === 0);
  expect(writes).toHaveLength(recordedAtMs === 0 ? 1 : 0);
  if (writes.length) expect(writes[0]).not.toHaveProperty("expected_plan_revision");
});

it("canonicalizes unset v2 fields so model_dump() readbacks never trigger conflict loops", async () => {
  let stored = { planRevision: "0", goals: [] as unknown[], tasks: [] as unknown[] };
  const putCount = { value: 0 };
  request.mockImplementation(async (_path, init) => {
    if (init.method === "GET") return Response.json(stored);
    putCount.value += 1;
    const body = JSON.parse(init.body);
    // Simulate backend Pydantic model_dump() emitting null/empty defaults for unset v2 keys
    stored = {
      planRevision: `rev-${putCount.value}`,
      goals: body.goals.map((g: Record<string, unknown>) => ({
        zone_id: null,
        kind: null,
        parent_goal_id: null,
        mode: null,
        stages_summary: [],
        ...g,
      })),
      tasks: body.tasks,
    };
    return Response.json({ updated: true, planRevision: stored.planRevision });
  });

  // Goal without v2 fields
  expect(await sync(1)).toBe(true);
  // Repeating sync compares local (omitted v2 keys) with GET (null/[] v2 keys)
  expect(await sync(1)).toBe(true);
  // Follow-up edit must NOT be blocked by state.conflicted = true
  expect(await sync(2)).toBe(true);
  expect(putCount.value).toBe(2);

  // Goal WITH v2 fields also round-trips cleanly
  const withV2 = {
    userId: session.ownerId,
    domainData: {
      _private: {
        goals: {
          schemaVersion: 1,
          items: [
            {
              id: "g2",
              title: "Save",
              outcome: "Target",
              category: "Money & Finance",
              taskIds: [],
              revision: 1,
              status: "active",
              createdAt: "2026-01-01T00:00:00Z",
              updatedAt: "2026-01-01T00:00:00Z",
              completedAt: null,
              deletedAt: null,
              zoneId: "money",
              kind: "goal",
              mode: "project",
              stages: [{ name: "Stage 1", steps: [{ title: "Step", owner: "user" }] }],
            },
          ],
        },
      },
    },
  };
  expect(await syncGoalsPlanToPodCustody(withV2)).toBe(true);
  expect(await syncGoalsPlanToPodCustody(withV2)).toBe(true);
  expect(putCount.value).toBe(3);
});

it("retries with v1-only goal fields when an older pod returns 422 and stays conflict-free on later syncs", async () => {
  const bodies: Record<string, unknown>[] = [];
  let stored = { planRevision: "0", goals: [] as Record<string, unknown>[], tasks: [] as unknown[] };
  request.mockImplementation(async (_path, init) => {
    if (init.method === "GET") return Response.json(stored);
    const body = JSON.parse(init.body) as { goals: Record<string, unknown>[]; tasks: unknown[] };
    bodies.push(body);
    if (body.goals.some((g) => "zone_id" in g || "mode" in g)) {
      return Response.json(
        {
          code: "GOALS_PROJECTION_INVALID",
          message: "Goals and Tasks projection payload failed contract validation.",
        },
        { status: 422 },
      );
    }
    const nextRev = `v1-ok-${bodies.length}`;
    stored = { planRevision: nextRev, goals: body.goals, tasks: body.tasks };
    return Response.json({ updated: true, planRevision: nextRev });
  });

  const makePayload = (revision: number) => ({
    userId: session.ownerId,
    domainData: {
      _private: {
        goals: {
          schemaVersion: 1,
          items: [
            {
              id: "g-roll",
              title: "Rollout",
              outcome: "Safe",
              category: null,
              taskIds: [],
              revision,
              status: "active",
              createdAt: "2026-01-01T00:00:00Z",
              updatedAt: "2026-01-01T00:00:00Z",
              completedAt: null,
              deletedAt: null,
              zoneId: "career",
              mode: "achieve",
            },
          ],
        },
      },
    },
  });

  expect(await syncGoalsPlanToPodCustody(makePayload(1))).toBe(true);
  expect(bodies).toHaveLength(2);
  const retryGoal = (bodies[1] as { goals: Record<string, unknown>[] }).goals[0]!;
  expect(retryGoal).not.toHaveProperty("zone_id");
  expect(retryGoal).not.toHaveProperty("mode");

  // Second sync re-reads the older pod's v1-only GET response and must match fingerprint without conflicting.
  expect(await syncGoalsPlanToPodCustody(makePayload(1))).toBe(true);
  expect(bodies).toHaveLength(2);

  // Follow-up edit PUTs v1-only directly (no 422 loop) and succeeds cleanly.
  expect(await syncGoalsPlanToPodCustody(makePayload(2))).toBe(true);
  expect(bodies).toHaveLength(3);
  const followUpGoal = (bodies[2] as { goals: Record<string, unknown>[] }).goals[0]!;
  expect(followUpGoal).not.toHaveProperty("zone_id");
  expect(followUpGoal).not.toHaveProperty("mode");
  expect(followUpGoal.revision).toBe(2);

  // Epoch renewal clears sticky v1Only so an upgraded pod receives v2 fields again.
  advanceVaultSessionEpoch();
  expect(await syncGoalsPlanToPodCustody(makePayload(3))).toBe(true);
  expect(bodies).toHaveLength(5);
  expect((bodies[3] as { goals: Record<string, unknown>[] }).goals[0]).toHaveProperty("zone_id", "career");
});

it.each([
  { code: "GOALS_PROJECTION_SECRET_REFUSED", message: "Secret-like text rejected" },
  { detail: [{ msg: "Invalid parent_goal_id" }] },
])("does not strip v2 fields on non-schema 422 responses (%o)", async (errorBody) => {
  const bodies: Record<string, unknown>[] = [];
  request.mockImplementation(async (_path, init) => {
    if (init.method === "GET") return Response.json({ planRevision: "0", goals: [], tasks: [] });
    bodies.push(JSON.parse(init.body));
    return Response.json(errorBody, { status: 422 });
  });
  const payload = {
    userId: session.ownerId,
    domainData: {
      _private: {
        goals: {
          schemaVersion: 1,
          items: [{
            id: "g-sec",
            title: "Secure",
            outcome: "Check",
            category: null,
            taskIds: [],
            revision: 1,
            status: "active",
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            completedAt: null,
            deletedAt: null,
            zoneId: "money",
            mode: "track",
          }],
        },
      },
    },
  };
  expect(await syncGoalsPlanToPodCustody(payload)).toBe(false);
  expect(bodies).toHaveLength(1);
});

it("collapses whitespace before slicing stages_summary and hydrates v2 fields on readback", async () => {
  const { readGoalsPlanFromPodCustody } = await import("@/lib/services/pod-goals-plan-sync");
  const payload = buildPodGoalsPlanPayload({
    _private: {
      goals: {
        schemaVersion: 1,
        items: [{
          id: "g-ws",
          title: "Read",
          outcome: "Daily",
          category: null,
          taskIds: [],
          revision: 1,
          status: "active",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
          completedAt: null,
          deletedAt: null,
          stages: [{ name: "  First\n\n  Stage   Name  ", steps: [{ title: "Step", owner: "user" }] }],
        }],
      },
    },
  });
  expect(payload?.goals[0]?.stages_summary).toEqual(["First Stage Name (1 steps)"]);

  request.mockImplementation(async () =>
    Response.json({
      planRevision: "rev-v2",
      recordedAtMs: 1_700_000_000_000,
      goals: [{
        id: "g-v2",
        title: "Zone goal",
        outcome: "Outcome",
        status: "active",
        target_date: null,
        task_ids: [],
        revision: 2,
        updated_at: "2026-01-02T00:00:00Z",
        zone_id: "health",
        kind: "goal",
        parent_goal_id: "parent_1",
        mode: "habit",
      }],
      tasks: [],
    }),
  );
  const readback = await readGoalsPlanFromPodCustody({ userId: session.ownerId });
  expect(readback.goals[0]).toMatchObject({
    id: "g-v2",
    zoneId: "health",
    kind: "goal",
    parentGoalId: "parent_1",
    mode: "habit",
  });
});

it("normalizes valid v2 wire fields and omits invalid zoneId or parentGoalId in mapGoal", () => {
  const payload = buildPodGoalsPlanPayload({
    _private: {
      goals: {
        schemaVersion: 1,
        items: [
          {
            id: "g-norm",
            title: "  Focus  ",
            outcome: "  Done  ",
            category: null,
            taskIds: [],
            revision: 1,
            status: "active",
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            completedAt: null,
            deletedAt: null,
            zoneId: "  HEALTH ",
            parentGoalId: "  parent_ok.1:2-3 ",
            mode: "habit",
          },
          {
            id: "g-bad-v2",
            title: "Drop bad v2",
            outcome: "Safe",
            category: null,
            taskIds: [],
            revision: 1,
            status: "active",
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            completedAt: null,
            deletedAt: null,
            zoneId: "unknown_zone",
            parentGoalId: "bad parent id with spaces",
          },
        ],
      },
    },
  });

  expect(payload?.goals[0]).toMatchObject({
    zone_id: "health",
    parent_goal_id: "parent_ok.1:2-3",
    mode: "habit",
  });
  expect(payload?.goals[1]).not.toHaveProperty("zone_id");
  expect(payload?.goals[1]).not.toHaveProperty("parent_goal_id");
});
