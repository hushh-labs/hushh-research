import { beforeEach, describe, expect, it, vi } from "vitest";

const ownerPodRequest = vi.hoisted(() => vi.fn());
const session = vi.hoisted(() => ({ owner: "owner", epoch: 0 }));
vi.mock("@/lib/services/api-service", () => ({ ApiService: { ownerPodRequest } }));
vi.mock("@/lib/auth/session-owner", () => ({ snapshotValidatedAuthSessionPrincipal: () => ({ ownerId: session.owner }) }));
vi.mock("@/lib/auth/firebase-session-owner", () => ({
  isFirebaseSessionOwnerCurrent: (principal: { ownerId: string }) => principal.ownerId === session.owner }));
vi.mock("@/lib/vault/session-epoch", () => ({
  snapshotVaultSessionEpoch: () => session.epoch, isVaultSessionEpochCurrent: (epoch: number) => epoch === session.epoch }));

import { syncMemoryDocumentToPod } from "@/lib/services/pod-memory-document-sync";

const save = (markdown: string, updatedAt: string | null = "2026-12-19T10:00:00.000Z", userId = "owner") =>
  syncMemoryDocumentToPod({ userId, markdown, updatedAt });
const sent = () => ownerPodRequest.mock.calls.map(([route, init]) => [route, init.method, JSON.parse(init.body)]);
const reply = (status: number) => new Response("{}", { status });

beforeEach(() => {
  ownerPodRequest.mockReset().mockImplementation(async () => reply(200));
  Object.assign(session, { owner: "owner", epoch: session.epoch + 1 });
});

describe("the sandbox's copy of memory.md", () => {
  it("sends each new text once and dates an unsaved memory before any save", async () => {
    await save("one", null);
    await save("one");
    await save("two");
    expect(sent()).toEqual([
      ["memory/document", "PUT", { markdown: "one", updatedAt: "1970-01-01T00:00:00.000Z" }],
      ["memory/document", "PUT", { markdown: "two", updatedAt: "2026-12-19T10:00:00.000Z" }],
    ]);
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
});
