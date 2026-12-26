import { beforeEach, describe, expect, it, vi } from "vitest";

const sharedRequest = vi.hoisted(() => vi.fn());

vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    apiFetch: sharedRequest,
  },
}));

import { SharedFilesAdapter } from "@/lib/files/shared/adapter";

function createSharedHarness(
  owner = "usr_shared_archive_9429",
  vaultKey = "c".repeat(64),
) {
  vi.stubGlobal("btoa", (value: string) =>
    Buffer.from(value, "binary").toString("base64"),
  );
  vi.stubGlobal("atob", (value: string) =>
    Buffer.from(value, "base64").toString("binary"),
  );

  const storage = new Map<string, { ciphertext: string; generation: string }>();
  let generation = 0;

  sharedRequest.mockImplementation(async (path: string, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const url = new URL(path, "https://fixture.invalid");
    const key = url.pathname;

    if (key.endsWith("/storage") && method === "POST") {
      return Response.json({ status: "accepted" });
    }
    if (key.endsWith("/storage") && method === "GET") {
      return Response.json({
        libraryId: "00000000-0000-4000-8000-000000000942",
        retention: {
          retentionLocked: false,
          softDeleteSeconds: 0,
          versioning: false,
          physicalDeletion: "not_requested_by_trash",
        },
      });
    }
    if (method === "DELETE") {
      storage.delete(key);
      return Response.json({ deleted: true });
    }
    if (method === "PUT") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const currentGen = storage.get(key)?.generation ?? "";
      if (currentGen !== body.expectedGeneration) {
        return Response.json(
          { detail: { code: "FILES_REVISION_CONFLICT" } },
          { status: 409 },
        );
      }
      const next = {
        ciphertext: String(body.ciphertext),
        generation: String(++generation),
      };
      storage.set(key, next);
      return Response.json({ generation: next.generation });
    }
    const segments = key.split("/");
    if (segments.length === 6) {
      const prefix = `${key}/`;
      const keys = [...storage.keys()]
        .filter((k) => k.startsWith(prefix))
        .map((k) => k.slice(prefix.length))
        .sort();
      return Response.json({ keys, cursor: "" });
    }
    return Response.json(
      storage.get(key) ?? { ciphertext: null, generation: "" },
    );
  });

  const access = {
    owner,
    vaultKey,
    ownerToken: "fixture-owner-token",
    check: () => undefined,
  };

  return {
    adapter: new SharedFilesAdapter(access),
    storage,
  };
}

async function call(
  adapter: SharedFilesAdapter,
  path: string,
  init: RequestInit = {},
) {
  const response = await adapter.request(path, init);
  return response.json();
}

describe("shared hosting Delete forever", () => {
  beforeEach(() => {
    sharedRequest.mockReset();
  });

  it("shreds a trashed file so it never reads again, and is safe to repeat", async () => {
    const { adapter } = createSharedHarness();
    const post = (body: unknown) => ({ method: "POST", body: JSON.stringify(body) });
    const created = await call(adapter, "/create", post({
      name: "clinic.txt", parent: "root", size: 5, request_id: "shared-purge-1",
    }));
    await adapter.request(`/chunk?file_id=${created.id}&index=0`, {
      method: "PUT", body: new TextEncoder().encode("hello"),
    });
    const ready = await call(adapter, "/complete", post({ file_id: created.id }));
    await expect(
      call(adapter, "/purge", post({ file_id: ready.id, revision: ready.revision, confirmed: true })),
    ).rejects.toThrow("FILES_NOT_TRASHED");
    const trashed = await call(adapter, "/mutate", post({
      file_id: ready.id, revision: ready.revision, operation: "trash", confirmed: true,
    }));
    await expect(
      call(adapter, "/purge", post({ file_id: ready.id, revision: trashed.revision })),
    ).rejects.toThrow("FILES_CONFIRMATION_REQUIRED");

    const receipt = await call(adapter, "/purge", post({
      file_id: ready.id, revision: trashed.revision, confirmed: true,
    }));

    expect(receipt).toMatchObject({ operation: "purge", files: 1 });
    expect(JSON.stringify(receipt)).not.toContain("clinic");
    await expect(call(adapter, `/entry?file_id=${ready.id}`)).rejects.toThrow("FILES_NOT_FOUND");
    await expect(
      adapter.request(`/chunk?file_id=${ready.id}&index=0`),
    ).rejects.toThrow("FILES_NOT_FOUND");
    expect((await call(adapter, "/list?parent=root&trash=true")).entries).toEqual([]);
    expect((await call(adapter, "/list?parent=root&trash=false")).entries).toEqual([]);
    const again = await call(adapter, "/purge", post({
      file_id: ready.id, revision: trashed.revision, confirmed: true,
    }));
    expect(again.alreadyComplete).toBe(true);
  });
});
