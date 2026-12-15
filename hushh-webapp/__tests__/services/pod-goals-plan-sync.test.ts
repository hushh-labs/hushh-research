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

import { resetPodGoalsPlanSyncCacheForTests, syncGoalsPlanToPodCustody } from "@/lib/services/pod-goals-plan-sync";

const sync = (revision: number) => syncGoalsPlanToPodCustody({
  userId: session.ownerId,
  domainData: { _private: { goals: { schemaVersion: 1, items: [{
    id: "g", title: "Run", outcome: "Finish", category: null, taskIds: [],
    revision, status: "active", createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z", completedAt: null, deletedAt: null,
  }] } } },
});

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
  const bases: string[] = [];
  request.mockImplementation(async (_path, init) => {
    if (init.method === "GET") return Response.json({ planRevision: version, goals: [], tasks: [] });
    bases.push(JSON.parse(init.body).expected_plan_revision);
    version = "cleared";
    return new Response(null, { status: 409 });
  });
  expect(await Promise.all([sync(1), sync(2)])).toEqual([false, false]);
  expect(await sync(2)).toBe(false);
  advanceVaultSessionEpoch();
  expect(await sync(2)).toBe(false);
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
  let stored = { planRevision: "initial", goals: [], tasks: [] };
  request.mockImplementation(async (_path, init) => {
    if (init.method === "GET") return Response.json(stored);
    const body = JSON.parse(init.body);
    bases.push(body.expected_plan_revision);
    if (bases.length === 1) {
      stored = { ...body, planRevision: "remote", goals: [{ ...body.goals[0], revision: 3 }] };
      return new Response(null, { status: 409 });
    }
    return Response.json({ updated: true, planRevision: "saved" });
  });
  expect(await sync(1)).toBe(false);
  expect(await sync(2)).toBe(false);
  expect(await sync(3)).toBe(true);
  expect(await sync(4)).toBe(true);
  expect(bases).toEqual(["initial", "remote"]);
});
