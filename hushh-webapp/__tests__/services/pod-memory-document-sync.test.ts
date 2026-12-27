import { beforeEach, describe, expect, it, vi } from "vitest";

const ownerPodRequest = vi.hoisted(() => vi.fn());
const session = vi.hoisted(() => ({ owner: "owner", epoch: 0 }));
const trackedApiRequests = vi.hoisted(() => vi.fn());
vi.mock("@/lib/services/api-service", () => ({ ApiService: { ownerPodRequest } }));
vi.mock("@/lib/auth/session-owner", () => ({ snapshotValidatedAuthSessionPrincipal: () => ({ ownerId: session.owner }) }));
vi.mock("@/lib/auth/firebase-session-owner", () => ({
  isFirebaseSessionOwnerCurrent: (principal: { ownerId: string }) => principal.ownerId === session.owner }));
vi.mock("@/lib/vault/session-epoch", () => ({
  snapshotVaultSessionEpoch: () => session.epoch, isVaultSessionEpochCurrent: (epoch: number) => epoch === session.epoch }));
vi.mock("@/lib/observability/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/observability/client")>()),
  trackApiRequestCompleted: trackedApiRequests,
}));

import { toDurationBucket, toEventResult, toStatusBucket } from "@/lib/observability/client";
import { normalizeApiPathToTemplate } from "@/lib/observability/route-map";
import { validateAndSanitizeEvent } from "@/lib/observability/schema";
import {
  confirmedMemoryCopy,
  getPodMemoryDocumentSyncTelemetry,
  resetPodMemoryDocumentSyncTelemetryForTests,
  syncMemoryDocumentToPod,
} from "@/lib/services/pod-memory-document-sync";

const save = (markdown: string, updatedAt: string | null = "2026-12-19T10:00:00.000Z", userId = "owner") =>
  syncMemoryDocumentToPod({ userId, markdown, updatedAt });
const sent = () => ownerPodRequest.mock.calls.map(([route, init]) => [route, init.method, JSON.parse(init.body)]);
const reply = (status: number) => new Response(status === 200 ? '{"stored":true}' : "{}", { status });

beforeEach(() => {
  ownerPodRequest.mockReset().mockImplementation(async () => reply(200));
  trackedApiRequests.mockReset();
  resetPodMemoryDocumentSyncTelemetryForTests();
  Object.assign(session, { owner: "owner", epoch: session.epoch + 1 });
});

describe("the sandbox's copy of memory.md", () => {
  it("only acknowledges the exact current receipt, including across a chat switch", async () => {
    const time = "2026-12-19T10:00:00.000Z";
    const old = save("Old city", time);
    const check = confirmedMemoryCopy("owner", "Old city", time);
    await save("New city", time);
    await old;
    expect(await check).toBe(false);
    expect(await confirmedMemoryCopy("owner", "New city", time)).toBe(true);
    expect(await confirmedMemoryCopy("owner", "New city", "2026-12-19T09:00:00.000Z")).toBe(false);
    session.epoch++;
    expect(await confirmedMemoryCopy("owner", "New city", time)).toBe(false);
    expect(sent()).toHaveLength(2);
  });

  it("sends each new text once and dates an unsaved memory before any save", async () => {
    await save("one", null);
    await save("one", null);
    await save("two");
    expect(sent()).toEqual([
      ["memory/document", "PUT", { markdown: "one", updatedAt: "1970-01-01T00:00:00.000Z" }],
      ["memory/document", "PUT", { markdown: "two", updatedAt: "2026-12-19T10:00:00.000Z" }],
    ]);
  });

  it("sends one save once, though the save and its report both ask for it", async () => {
    const answers = await Promise.all([save("one"), save("one"), save("one", "2026-12-19T09:59:59.000Z")]);
    expect(answers).toEqual([true, true, true]);
    expect(ownerPodRequest).toHaveBeenCalledOnce();
  });

  it("sends an old text again when a later save returns to it", async () => {
    await save("one");
    // Another device saved more since; this one then removed it.
    expect(await save("one", "2026-12-19T11:00:00.000Z")).toBe(true);
    expect(ownerPodRequest).toHaveBeenCalledTimes(2);
  });

  it("never confirms from an answer it could not read", async () => {
    ownerPodRequest.mockImplementation(async () => new Response("<html>"));
    expect(await save("one")).toBe(false);
    expect(await save("one")).toBe(false);
  });

  it.each([[true, true], [false, false]])("confirms a cleared copy only when it was stored: %s", async (stored, confirmed) => {
    ownerPodRequest.mockImplementationOnce(async () => reply(422))
      .mockImplementationOnce(async () => new Response(JSON.stringify({ stored })));
    expect(await save("looks like a key")).toBe(confirmed);
  });

  describe("what is known about each fact", () => {
    const provenance = { uploads: [{ name: "garden plan.txt", compiledAt: "2026-12-24T12:00:00.000Z", factIds: ["wcl_1"] }], firstSaved: { wcl_1: "2026-12-24" } };
    const named = (markdown: string, updatedAt = "2026-12-19T10:00:00.000Z") =>
      syncMemoryDocumentToPod({ userId: "owner", markdown, updatedAt, provenance });
    const takesIt = async () => new Response('{"stored":true,"provenanceVersion":1}');
    const bodies = () => sent().map(([, , body]) => [body.markdown, Boolean(body.provenance)]);

    it("never goes to a sandbox that has not said it takes it", async () => {
      expect(await named("one")).toBe(true);
      expect(await named("two")).toBe(true);
      expect(bodies()).toEqual([["one", false], ["two", false]]);
    });

    it("follows the first answer, then travels with each save", async () => {
      ownerPodRequest.mockImplementation(takesIt);
      expect(await named("one")).toBe(true);
      expect(await named("one")).toBe(true);
      expect(await named("two")).toBe(true);
      expect(bodies()).toEqual([["one", false], ["one", true], ["two", true]]);
    });

    it("never costs the owner the copy when the sandbox was moved back to an older version", async () => {
      ownerPodRequest.mockImplementation(takesIt);
      await named("one");
      ownerPodRequest.mockReset().mockImplementation(async (_route, init) => reply(JSON.parse(init.body).provenance ? 422 : 200));
      expect(await named("two")).toBe(true);
      expect(await named("three")).toBe(true);
      expect(bodies()).toEqual([["two", true], ["two", false], ["three", false]]);
    });

    it("does not undo a confirmed save when sending it fails", async () => {
      ownerPodRequest.mockImplementationOnce(takesIt).mockRejectedValueOnce(new Error("offline"));
      expect(await named("one")).toBe(true);
      expect(ownerPodRequest).toHaveBeenCalledTimes(2);
    });

    it("is sent again when only it changed", async () => {
      ownerPodRequest.mockImplementation(takesIt);
      await named("one");
      await syncMemoryDocumentToPod({ userId: "owner", markdown: "one", updatedAt: "2026-12-19T10:00:00.000Z",
        provenance: { ...provenance, firstSaved: { wcl_1: "2026-12-01" } } });
      expect(ownerPodRequest).toHaveBeenCalledTimes(3);
    });
  });

  it("skips texts that were replaced while one was being sent", async () => {
    let release!: () => void;
    ownerPodRequest.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(reply(200)); }));
    const first = save("one");
    void save("two");
    const last = save("three");
    release();
    await Promise.all([first, last]);
    expect(sent().map(([, , body]) => body.markdown)).toEqual(["one", "three"]);
  });

  it("clears the copy when the sandbox refuses the text, so nothing removed lingers", async () => {
    ownerPodRequest.mockImplementationOnce(async () => reply(422));
    await save("looks like a key");
    expect(sent().map(([, , body]) => body.markdown)).toEqual(["looks like a key", null]);
  });

  it("does not count a text as stored when the sandbox kept a newer copy", async () => {
    ownerPodRequest.mockImplementationOnce(async () => new Response('{"stored":false}'));
    await save("one");
    await save("one");
    expect(ownerPodRequest).toHaveBeenCalledTimes(2);
  });

  it.each([404, 503])("tries again at the next save or chat after a %i", async (status) => {
    ownerPodRequest.mockImplementationOnce(async () => reply(status));
    await save("one");
    await save("one");
    expect(ownerPodRequest).toHaveBeenCalledTimes(2);
  });

  it("never sends another owner's memory, or anything after a lock", async () => {
    await save("one", null, "someone-else");
    expect(ownerPodRequest).not.toHaveBeenCalled();
    let release!: () => void;
    ownerPodRequest.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(reply(200)); }));
    const first = save("one");
    void save("two");
    session.epoch += 1;
    release();
    await first;
    expect(ownerPodRequest).toHaveBeenCalledOnce();
  });

  it("retries transient 502/503/504 and network failures with exponential backoff until the restarted pod accepts the write", async () => {
    vi.useFakeTimers();
    try {
      ownerPodRequest
        .mockRejectedValueOnce(new Error("network reset"))
        .mockResolvedValueOnce(reply(502))
        .mockResolvedValueOnce(reply(504))
        .mockResolvedValueOnce(reply(200));

      const pending = save("after-delete");
      await vi.runAllTimersAsync();
      await pending;

      expect(ownerPodRequest).toHaveBeenCalledTimes(4);
      // Now stored: identical text does not resend.
      await save("after-delete");
      expect(ownerPodRequest).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-enqueues via deferred retry when a pod restart outlasts immediate attempts", async () => {
    vi.useFakeTimers();
    try {
      ownerPodRequest
        .mockResolvedValueOnce(reply(503))
        .mockResolvedValueOnce(reply(503))
        .mockResolvedValueOnce(reply(503))
        .mockResolvedValueOnce(reply(503))
        .mockResolvedValueOnce(reply(200));

      const initial = save("durable-after-restart");
      await vi.advanceTimersByTimeAsync(3_000);
      await initial;
      expect(ownerPodRequest).toHaveBeenCalledTimes(4);

      // Deferred retry fires once pod finishes restarting and converges the write.
      await vi.advanceTimersByTimeAsync(15_500);
      expect(ownerPodRequest).toHaveBeenCalledTimes(5);
      await save("durable-after-restart");
      expect(ownerPodRequest).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("immediately wakes retry backoff when a newer delete or save supersedes an older failing copy", async () => {
    vi.useFakeTimers();
    try {
      ownerPodRequest
        .mockResolvedValueOnce(reply(503))
        .mockResolvedValueOnce(reply(200));

      const first = save("old-fact");
      await vi.waitFor(() => expect(ownerPodRequest).toHaveBeenCalledTimes(1));
      const second = save("fact-deleted");
      await Promise.all([first, second]);
      expect(sent().map(([, , body]) => body.markdown)).toEqual(["old-fact", "fact-deleted"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("reviewed Pod additions", () => {
  const copy = { userId: "owner", markdown: "one", updatedAt: null };
  const response = (pendingFacts: unknown, stored = true) => Response.json({ stored, pendingFacts });

  it("requests the protected response only on explicit exchanges, including an unchanged wake", async () => {
    const exchange = vi.fn(async () => {});
    ownerPodRequest.mockImplementation(async () => response(["Likes tea"]));
    await syncMemoryDocumentToPod(copy);
    await syncMemoryDocumentToPod({ ...copy, exchange });
    await syncMemoryDocumentToPod({ ...copy, exchange: false });
    expect(ownerPodRequest.mock.calls.map(([path]) => path)).toEqual([
      "memory/document", "memory/document?pending_facts=1", "memory/document?pending_facts=0",
    ]);
    expect(exchange).toHaveBeenCalledExactlyOnceWith(["Likes tea"]);
    expect(sent().every(([, , body]) => Object.keys(body).sort().join() === "markdown,updatedAt")).toBe(true);
  });

  it("does not consume a stale, malformed, oversized or previous-unlock response", async () => {
    const exchange = vi.fn(async () => {});
    for (const answer of [response(["stale"], false), response([{}]), response(["x".repeat(1025)]),
      response(Array(129).fill("over limit"))]) {
      ownerPodRequest.mockResolvedValueOnce(answer);
      await syncMemoryDocumentToPod({ ...copy, exchange });
    }
    ownerPodRequest.mockImplementationOnce(async () => { session.epoch++; return response(["late"]); });
    await expect(syncMemoryDocumentToPod({ ...copy, exchange })).resolves.toBe(false);
    expect(exchange).not.toHaveBeenCalled();
  });
});

describe("content-free pod sync telemetry", () => {
  it("tracks PUT outcomes, retry counts, deferred retries, secret clears, and client refusals with zero markdown or owner leakage", async () => {
    vi.useFakeTimers();
    try {
      const secretMarkdown = "# Private Journal\n- Account pin 994411 at Oakridge";
      // 1. Transient retry then 200 success.
      ownerPodRequest
        .mockRejectedValueOnce(new Error("socket reset"))
        .mockResolvedValueOnce(reply(503))
        .mockResolvedValueOnce(reply(200));
      const recovered = save(secretMarkdown);
      await vi.runAllTimersAsync();
      expect(await recovered).toBe(true);
      expect(getPodMemoryDocumentSyncTelemetry()).toMatchObject({
        puts: 3,
        succeeded: 1,
        retries: 2,
        networkFailures: 1,
        lastStatus: 200,
        lastOutcome: "stored",
      });
      expect(trackedApiRequests).toHaveBeenCalledWith(
        expect.objectContaining({
          path: "/api/one/pod/memory/document",
          httpMethod: "PUT",
          statusCode: 200,
          retryCount: 2,
        }),
      );

      // 2. Non-retryable 404 client refusal.
      ownerPodRequest.mockResolvedValueOnce(reply(404));
      expect(await save(`${secretMarkdown}\n- updated`, "2026-12-19T11:00:00.000Z")).toBe(false);
      expect(getPodMemoryDocumentSyncTelemetry()).toMatchObject({
        clientRefusals: 1,
        lastStatus: 404,
        lastOutcome: "client_refused",
      });

      // 3. 422 secret clear records secretClears counter and emits api_request_completed.
      ownerPodRequest
        .mockResolvedValueOnce(reply(422))
        .mockResolvedValueOnce(reply(200));
      expect(await save(`${secretMarkdown}\n- secret`, "2026-12-19T12:00:00.000Z")).toBe(true);
      expect(getPodMemoryDocumentSyncTelemetry()).toMatchObject({
        secretClears: 1,
        lastStatus: 200,
        lastOutcome: "secret_cleared",
      });

      // 4. Exhausted immediate retries schedule a deferred retry.
      ownerPodRequest
        .mockResolvedValueOnce(reply(503))
        .mockResolvedValueOnce(reply(503))
        .mockResolvedValueOnce(reply(503))
        .mockResolvedValueOnce(reply(503))
        .mockResolvedValueOnce(reply(200));
      const deferred = save(`${secretMarkdown}\n- restart`, "2026-12-19T13:00:00.000Z");
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await deferred).toBe(false);
      expect(getPodMemoryDocumentSyncTelemetry()).toMatchObject({
        deferredRetries: 1,
        lastStatus: 503,
        lastOutcome: "deferred_retry",
      });
      await vi.advanceTimersByTimeAsync(15_500);
      expect(getPodMemoryDocumentSyncTelemetry().lastOutcome).toBe("stored");

      // 5. Every emitted api_request_completed call normalizes cleanly and passes strict schema validation with zero content leakage.
      expect(trackedApiRequests.mock.calls.length).toBeGreaterThanOrEqual(5);
      for (const [call] of trackedApiRequests.mock.calls) {
        const endpointTemplate = normalizeApiPathToTemplate(call.path);
        expect(endpointTemplate).toBe("/api/one/pod/memory/document");
        const statusBucket = toStatusBucket(call.statusCode, call.httpMethod, endpointTemplate);
        const checked = validateAndSanitizeEvent("api_request_completed", {
          env: "uat",
          platform: "web",
          event_category: "system",
          app_version: "1.0.0",
          endpoint_template: endpointTemplate,
          http_method: call.httpMethod,
          result: toEventResult(statusBucket),
          status_bucket: statusBucket,
          duration_ms_bucket: toDurationBucket(call.durationMs),
          retry_count: call.retryCount,
        });
        expect(checked.fatal).toBe(false);
        expect(checked.ok).toBe(true);
      }
      const serialized = JSON.stringify([trackedApiRequests.mock.calls, getPodMemoryDocumentSyncTelemetry()]);
      expect(serialized).not.toContain("994411");
      expect(serialized).not.toContain("Oakridge");
      expect(serialized).not.toContain("Private Journal");
    } finally {
      vi.useRealTimers();
    }
  });
});
