/**
 * The owner's direct line to their pod, from the app's side.
 *
 * What these pin: the app key is generated once and never exported; the pinned
 * endpoint refuses a version regression and a re-keying without a bump; the
 * challenge is signed in the byte-exact shape the pod verifies (DER ECDSA over the
 * payload the pod returned); a revocation the pod cannot receive becomes an
 * owner-signed intent couriered through the hub and reported as PENDING, never as
 * done.
 */
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ownerPodRequest } from "@/lib/services/pod-app-access";
import { publishValidatedAuthSessionOwner, publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import * as ownerPod from "@/lib/services/owner-pod-endpoint";
import { endpointBody, FakeWorld, json, POD_URL, USER, verifyDer } from "../fixtures/owner-pod";

vi.mock("@/lib/services/auth-service", () => ({ AuthService: { getCurrentUser: () => ({ uid: USER }) } }));

describe("owner pod endpoint", () => {
  let world: FakeWorld;

  beforeEach(async () => {
    world = new FakeWorld();
    await ownerPod.forgetOwnerPodState(USER);
  });

  afterEach(async () => {
    await ownerPod.forgetOwnerPodState(USER);
  });

  it.each([
    ["AUTH_INDEPENDENT_SIGN_IN_REQUIRED", "AUTH_INDEPENDENT_SIGN_IN_REQUIRED"],
    ["TRUSTED_DEVICE_BROWSER_APPROVAL_REQUIRED", "TRUSTED_DEVICE_BROWSER_APPROVAL_REQUIRED"],
    ["TRUSTED_DEVICE_REVIEW_SESSION_REFUSED", "TRUSTED_DEVICE_REVIEW_SESSION_REFUSED"],
    ["private server text", null],
    [["AUTH_INDEPENDENT_SIGN_IN_REQUIRED"], null],
    [undefined, null],
  ])("retains only a known enrollment refusal for %j", async (code, refusal) => {
    const hub = vi.fn(async () => json({ detail: { code, message: "private server text" } }, 403));
    const result = ownerPod.ensureAppEnrollment(USER, { ...world.transport(), hub });
    await expect(result).rejects.toMatchObject({
      code: "SELF_ENROLL_FAILED:403", message: "SELF_ENROLL_FAILED:403", refusal,
    });
    expect(hub).toHaveBeenCalledTimes(1);
    expect(await ownerPod.readCurrentBrowserSubjectId(USER)).toBeNull();
  });

  it("asks a refused sign-in once a minute, and at once after the sign-in changes", async () => {
    let now = 1_000_000;
    const hub = vi.fn(async () => json({ detail: { code: "AUTH_INDEPENDENT_SIGN_IN_REQUIRED" } }, 403));
    const ask = () => ownerPod.ensureAppEnrollment(USER, { ...world.transport(), hub, now: () => now })
      .catch((error: { refusal?: string }) => error.refusal);
    for (let read = 0; read < 5; read += 1) expect(await ask()).toBe("AUTH_INDEPENDENT_SIGN_IN_REQUIRED");
    expect(hub).toHaveBeenCalledTimes(1);
    now += 60_000;
    await ask();
    expect(hub).toHaveBeenCalledTimes(2);
    try {
      publishValidatedAuthSessionPrincipal({ firebaseUid: USER, ownerId: USER, accountGeneration: 0 });
      await ask();
      expect(hub).toHaveBeenCalledTimes(3);
    } finally {
      publishValidatedAuthSessionPrincipal(null);
    }
  });

  it("ignores enrollment refusal codes at other statuses", async () => {
    const hub = vi.fn(async () => json({ detail: { code: "AUTH_INDEPENDENT_SIGN_IN_REQUIRED" } }, 503));
    await expect(ownerPod.ensureAppEnrollment(USER, { ...world.transport(), hub }))
      .rejects.toThrow("SELF_ENROLL_FAILED:503");
  });

  it.each([undefined, "hussh_hosted"])("requires signed managed placement for gcp: %s", async marker => {
    world.deploymentTarget = "gcp";
    world.hostingMode = marker;
    const session = ownerPod.refreshEndpointFromHub(USER, world.transport());
    if (marker) {
      expect((await session).url).toBe(POD_URL);
      expect(world.admitted).toHaveLength(1);
      expect((await ownerPod.loadPinnedEndpoint(USER))?.url).toBe(POD_URL);
    } else {
      await expect(session).rejects.toThrow("BINDING_OWNER_OR_ENDPOINT_MISMATCH");
      expect(world.calls.filter(call => call.target === "direct")).toHaveLength(0);
      expect(await ownerPod.loadPinnedEndpoint(USER)).toBeNull();
    }
  });

  it("admits pooled ACE /u/{hushhId} edge URLs and refuses mismatched /u paths", async () => {
    world.deploymentTarget = "ace";
    world.hostingMode = undefined;
    const pooledUrl = "https://sandbox-edge.dev.one.hussh.ai/u/ha1_owner";
    world.endpoint = endpointBody({ url: pooledUrl });
    const session = await ownerPod.refreshEndpointFromHub(USER, world.transport());
    expect(session.url).toBe(pooledUrl);

    await ownerPod.forgetOwnerPodState(USER);
    world.endpoint = endpointBody({ url: "https://sandbox-edge.dev.one.hussh.ai/u/ha1_other" });
    await expect(ownerPod.refreshEndpointFromHub(USER, world.transport())).rejects.toThrow(
      "ENDPOINT_MALFORMED",
    );
  });

  it("does not enroll a fresh browser during bounded reviewer reads, while normal enrollment remains available", async () => {
    const previous = window.__HUSHH_NATIVE_TEST__;
    try {
      window.__HUSHH_NATIVE_TEST__ = {
        enabled: true, autoReviewerLogin: true, reviewerMutationPolicy: "bounded_mutation",
      };
      await expect(ownerPod.ensureAppEnrollment(USER, world.transport()))
        .rejects.toThrow("POD_ENROLLMENT_REQUIRES_OWNER_SESSION");
      expect(world.calls).toHaveLength(0);
      window.__HUSHH_NATIVE_TEST__ = previous;
      expect(await ownerPod.ensureAppEnrollment(USER, world.transport())).toBe("tdv_app_1");
      window.__HUSHH_NATIVE_TEST__ = {
        enabled: true, autoReviewerLogin: true, reviewerMutationPolicy: "bounded_mutation",
      };
      expect(await ownerPod.ensureAppEnrollment(USER, world.transport())).toBe("tdv_app_1");
      expect(world.calls.filter(call => call.url.endsWith("/self-enroll"))).toHaveLength(1);
    } finally {
      window.__HUSHH_NATIVE_TEST__ = previous;
    }
  });

  it("shares cold discovery across 14 Calendar reads without combining their actual work", async () => {
    publishValidatedAuthSessionPrincipal({ firebaseUid: USER, ownerId: USER, accountGeneration: 0 });
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => json({}));
    const ports = { transport: async () => world.transport(), fetch };
    try {
      const enrollment = ownerPod.ensureAppEnrollment(USER, world.transport());
      await Promise.all(Array.from({ length: 14 }, () =>
        ownerPodRequest("calendar/schedule/today", { method: "POST" }, ports),
      ));
      await enrollment;
      expect(world.calls.filter(call => call.url.endsWith("/personal-agent/endpoint"))).toHaveLength(1);
      expect(world.calls.filter(call => call.url === "/api/account/trusted-devices/self-enroll")).toHaveLength(1);
      expect(world.admitted).toHaveLength(1);
      expect(fetch).toHaveBeenCalledTimes(14);
      const sessions = fetch.mock.calls.map(([, init]) => new Headers(init.headers).get("Authorization"));
      expect(new Set(sessions).size).toBe(1);
      expect(sessions[0]).toMatch(/^Bearer pst1\./);
      expect(fetch.mock.calls.every(([url]) => url === POD_URL + "/api/one/pod/calendar/schedule/today")).toBe(true);
      // A late caller that observed a missing pin before admission reuses the verified revision.
      await ownerPod.refreshEndpointFromHub(USER, world.transport(), "if-missing");
      expect(world.calls.filter(call => call.url.endsWith("/personal-agent/endpoint"))).toHaveLength(1);
    } finally {
      publishValidatedAuthSessionPrincipal(null);
    }
  });

  it("honors a forced refresh and a queued replacement even during cold discovery", async () => {
    const discover = () => ownerPod.refreshEndpointFromHub(USER, world.transport(), "if-missing");
    const first = discover();
    const clear = ownerPod.clearPinnedPodEndpoint(USER);
    const replacement = discover();
    await Promise.all([first, clear, replacement]);
    expect(world.calls.filter(call => call.url.endsWith("/personal-agent/endpoint"))).toHaveLength(2);
    expect(await ownerPod.loadPinnedEndpoint(USER)).not.toBeNull();
    world.endpoint = endpointBody({ endpointVersion: 2 });
    await expect(ownerPod.refreshEndpointFromHub(USER, world.transport())).resolves.toMatchObject({ endpointVersion: 2 });
    await expect(discover()).resolves.toMatchObject({ endpointVersion: 2 });
    expect(world.calls.filter(call => call.url.endsWith("/personal-agent/endpoint"))).toHaveLength(3);
  });

  it("shares a refusal only within one owner session and retries immediately", async () => {
    const hub = vi.fn(async () => json({}, 503));
    const discover = (id = USER) => ownerPod.refreshEndpointFromHub(id, { ...world.transport(), hub }, "if-missing");
    publishValidatedAuthSessionOwner(USER);
    try {
      const burst = Array.from({ length: 14 }, () => discover());
      const other = discover("other-owner");
      publishValidatedAuthSessionOwner(null);
      publishValidatedAuthSessionOwner(USER);
      const results = await Promise.allSettled([...burst, other, discover()]);
      expect(results.every(r => r.status === "rejected")).toBe(true);
      expect(hub).toHaveBeenCalledTimes(3);
      await expect(discover()).rejects.toThrow("ENDPOINT_UNAVAILABLE:503");
      expect(hub).toHaveBeenCalledTimes(4);
    } finally {
      publishValidatedAuthSessionOwner(null);
    }
  });

  it("shares a disabled hosting refusal across background reads and rechecks on explicit retry", async () => {
    const hub = vi.fn(async () => json({ detail: { code: "PERSONAL_AGENT_DISABLED" } }, 404));
    const transport = { ...world.transport(), hub };
    const refusal = "ENDPOINT_UNAVAILABLE:PERSONAL_AGENT_DISABLED";
    for (let i = 0; i < 5; i++) {
      await expect(ownerPod.refreshEndpointFromHub(USER, transport, "if-missing")).rejects.toThrow(refusal);
    }
    expect(hub).toHaveBeenCalledTimes(1);
    await expect(ownerPod.refreshEndpointFromHub(USER, transport)).rejects.toThrow(refusal);
    expect(hub).toHaveBeenCalledTimes(2);
  });

  it("applies bounded exponential backoff (10s -> 20s -> 40s -> 60s) on if-missing POD_DIRECT_NOT_READY and 404 refusals", async () => {
    world.now = 1_000_000;
    const hub = vi.fn(async () =>
      json({ detail: { code: "POD_DIRECT_NOT_READY" } }, 409),
    );
    const discover = () =>
      ownerPod.refreshEndpointFromHub(USER, { ...world.transport(), hub }, "if-missing");

    // Attempt 1 -> 10s backoff
    await expect(discover()).rejects.toThrow("ENDPOINT_UNAVAILABLE:POD_DIRECT_NOT_READY");
    expect(hub).toHaveBeenCalledTimes(1);

    // Suppressed throughout [0, 10_000) ms
    world.now += 9_999;
    await expect(discover()).rejects.toThrow("ENDPOINT_UNAVAILABLE:POD_DIRECT_NOT_READY");
    await expect(discover()).rejects.toThrow("ENDPOINT_UNAVAILABLE:POD_DIRECT_NOT_READY");
    expect(hub).toHaveBeenCalledTimes(1);

    // Attempt 2 at +10s -> 20s backoff
    world.now += 1;
    await expect(discover()).rejects.toThrow("ENDPOINT_UNAVAILABLE:POD_DIRECT_NOT_READY");
    expect(hub).toHaveBeenCalledTimes(2);
    world.now += 19_999;
    await expect(discover()).rejects.toThrow("ENDPOINT_UNAVAILABLE:POD_DIRECT_NOT_READY");
    expect(hub).toHaveBeenCalledTimes(2);

    // Attempt 3 at +20s -> 40s backoff
    world.now += 1;
    await expect(discover()).rejects.toThrow("ENDPOINT_UNAVAILABLE:POD_DIRECT_NOT_READY");
    expect(hub).toHaveBeenCalledTimes(3);
    world.now += 39_999;
    await expect(discover()).rejects.toThrow("ENDPOINT_UNAVAILABLE:POD_DIRECT_NOT_READY");
    expect(hub).toHaveBeenCalledTimes(3);

    // Attempt 4 at +40s -> 60s backoff
    world.now += 1;
    await expect(discover()).rejects.toThrow("ENDPOINT_UNAVAILABLE:POD_DIRECT_NOT_READY");
    expect(hub).toHaveBeenCalledTimes(4);
    world.now += 59_999;
    await expect(discover()).rejects.toThrow("ENDPOINT_UNAVAILABLE:POD_DIRECT_NOT_READY");
    expect(hub).toHaveBeenCalledTimes(4);

    // Attempt 5 at +60s -> stays capped at 60s
    world.now += 1;
    await expect(discover()).rejects.toThrow("ENDPOINT_UNAVAILABLE:POD_DIRECT_NOT_READY");
    expect(hub).toHaveBeenCalledTimes(5);
    world.now += 59_999;
    await expect(discover()).rejects.toThrow("ENDPOINT_UNAVAILABLE:POD_DIRECT_NOT_READY");
    expect(hub).toHaveBeenCalledTimes(5);
    world.now += 1;
    await expect(discover()).rejects.toThrow("ENDPOINT_UNAVAILABLE:POD_DIRECT_NOT_READY");
    expect(hub).toHaveBeenCalledTimes(6);

    // 404 endpoint-not-found uses the same negative-cache suppression
    await ownerPod.forgetOwnerPodState(USER);
    const hub404 = vi.fn(async () => json({}, 404));
    const discover404 = () =>
      ownerPod.refreshEndpointFromHub(USER, { ...world.transport(), hub: hub404 }, "if-missing");
    await expect(discover404()).rejects.toThrow("ENDPOINT_UNAVAILABLE:404");
    await expect(discover404()).rejects.toThrow("ENDPOINT_UNAVAILABLE:404");
    expect(hub404).toHaveBeenCalledTimes(1);
  });

  it("bypasses and resets negative-cache backoff on explicit refresh, state clears, session changes, and separate users", async () => {
    world.now = 2_000_000;
    const hub409 = vi.fn(async () =>
      json({ detail: { code: "POD_DIRECT_NOT_READY" } }, 409),
    );
    const discover409 = (id = USER) =>
      ownerPod.refreshEndpointFromHub(id, { ...world.transport(), hub: hub409 }, "if-missing");

    publishValidatedAuthSessionOwner(USER);
    try {
      // Seed backoff for USER
      await expect(discover409(USER)).rejects.toThrow("ENDPOINT_UNAVAILABLE:POD_DIRECT_NOT_READY");
      expect(hub409).toHaveBeenCalledTimes(1);

      // Different user is isolated and probes immediately
      await expect(discover409("other-owner")).rejects.toThrow("ENDPOINT_UNAVAILABLE:POD_DIRECT_NOT_READY");
      expect(hub409).toHaveBeenCalledTimes(2);
      await ownerPod.forgetOwnerPodState("other-owner");

      // Explicit mode="refresh" bypasses backoff immediately and admits when pod becomes ready
      const pinned = await ownerPod.refreshEndpointFromHub(USER, world.transport(), "refresh");
      expect(pinned.url).toBe(POD_URL);

      // clearPinnedPodEndpoint clears backoff immediately
      await ownerPod.clearPinnedPodEndpoint(USER);
      await expect(discover409(USER)).rejects.toThrow("ENDPOINT_UNAVAILABLE:POD_DIRECT_NOT_READY");
      expect(hub409).toHaveBeenCalledTimes(3);
      await expect(discover409(USER)).rejects.toThrow("ENDPOINT_UNAVAILABLE:POD_DIRECT_NOT_READY");
      expect(hub409).toHaveBeenCalledTimes(3);
      await ownerPod.clearPinnedPodEndpoint(USER);
      await expect(discover409(USER)).rejects.toThrow("ENDPOINT_UNAVAILABLE:POD_DIRECT_NOT_READY");
      expect(hub409).toHaveBeenCalledTimes(4);

      // forgetOwnerPodState clears backoff immediately
      await ownerPod.forgetOwnerPodState(USER);
      await expect(discover409(USER)).rejects.toThrow("ENDPOINT_UNAVAILABLE:POD_DIRECT_NOT_READY");
      expect(hub409).toHaveBeenCalledTimes(5);

      // Auth session change clears backoff immediately
      publishValidatedAuthSessionOwner(null);
      publishValidatedAuthSessionOwner(USER);
      await expect(discover409(USER)).rejects.toThrow("ENDPOINT_UNAVAILABLE:POD_DIRECT_NOT_READY");
      expect(hub409).toHaveBeenCalledTimes(6);

      // Vault session epoch advance clears backoff immediately
      advanceVaultSessionEpoch();
      await expect(discover409(USER)).rejects.toThrow("ENDPOINT_UNAVAILABLE:POD_DIRECT_NOT_READY");
      expect(hub409).toHaveBeenCalledTimes(7);
    } finally {
      publishValidatedAuthSessionOwner(null);
      await ownerPod.forgetOwnerPodState("other-owner");
    }
  });

  it("verifies a current signed reviewer pin without admitting, rotating or renewing", async () => {
    const transport = world.transport();
    const read = () => ownerPod.reviewerReadConnection(USER, transport);
    await expect(read()).rejects.toThrow("POD_REVIEWER_READ_UNAVAILABLE");
    expect(world.calls.every(call => call.target === "hub" && call.init.method === "GET")).toBe(true);
    const pin = await ownerPod.refreshEndpointFromHub(USER, transport);
    const admitted = await ownerPod.currentPodConnection(USER, transport);
    world.calls.length = 0;
    expect((await read()).session).toEqual(admitted.session);
    const original = world.endpoint;
    world.endpoint = endpointBody({ endpointVersion: 2 });
    await expect(read()).rejects.toThrow("POD_REVIEWER_READ_UNAVAILABLE");
    world.endpoint = { ...original, url: "https://other.invalid" };
    await expect(read()).rejects.toThrow(/SIGNATURE/);
    world.endpoint = original;
    world.now = admitted.session.expiresAt - 15_000;
    await expect(read()).rejects.toThrow("POD_REVIEWER_READ_UNAVAILABLE");
    expect(await ownerPod.loadPinnedEndpoint(USER)).toEqual(pin);
    expect(world.calls.every(call => call.target === "hub" && call.init.method === "GET")).toBe(true);
  });

  it("shares cold admission across concurrent requests without replacing the app identity", async () => {
    const enrollment = ownerPod.ensureAppEnrollment(USER, world.transport());
    const connections = await Promise.all(Array.from({ length: 3 }, async () => {
      await ownerPod.refreshEndpointFromHub(USER, world.transport());
      return ownerPod.currentPodConnection(USER, world.transport());
    }));
    await enrollment;
    expect(world.calls.filter(call => call.url === "/api/account/trusted-devices/self-enroll")).toHaveLength(1);
    expect(world.admitted).toHaveLength(1);
    expect(connections.every(value => value.session.session === connections[0].session.session)).toBe(true);
    expect(connections.every(value => value.endpoint.podKeyId === "podk_1")).toBe(true);
  });

  it("keeps validated admission evidence in memory and binds it to the exact session", async () => {
    await ownerPod.refreshEndpointFromHub(USER, world.transport());
    const connection = await ownerPod.currentPodConnection(USER, world.transport());
    expect(connection.directVerifiedAt).toBeGreaterThan(0);
    expect(await ownerPod.loadPinnedEndpoint(USER)).not.toHaveProperty("directVerifiedAt");
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(ownerPod.OWNER_POD_DB_NAME);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction("pins", "readwrite");
        const store = tx.objectStore("pins");
        const read = store.get(USER);
        read.onsuccess = () => {
          expect(read.result.session).not.toHaveProperty("directVerifiedAt");
          store.put({ ...read.result, session: { ...read.result.session, sid: "pss_other" } });
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
    expect((await ownerPod.currentPodConnection(USER, world.transport())).directVerifiedAt).toBeUndefined();
  });

  it("does not refresh admission evidence when persistence delays a validated response", async () => {
    const admittedAt = Date.now();
    let clock = admittedAt;
    world.now = admittedAt;
    const date = vi.spyOn(Date, "now").mockImplementation(() => clock);
    const original = IDBDatabase.prototype.transaction;
    const transactions = vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (
      this: IDBDatabase, stores: string | string[], mode?: IDBTransactionMode, options?: IDBTransactionOptions,
    ) {
      if (stores === "pins" && mode === "readwrite" && world.admitted.length === 1) {
        clock = admittedAt + 60_001;
      }
      return original.call(this, stores, mode, options);
    });
    try {
      await ownerPod.refreshEndpointFromHub(USER, world.transport());
      const connection = await ownerPod.currentPodConnection(USER, world.transport());
      expect(clock).toBe(admittedAt + 60_001);
      expect(connection.directVerifiedAt).toBe(admittedAt);
    } finally {
      transactions.mockRestore();
      date.mockRestore();
    }
  });

  it("rejects a tampered signed destination before any direct request", async () => {
    world.endpoint.url = "https://attacker.example";
    await expect(ownerPod.refreshEndpointFromHub(USER, world.transport())).rejects.toThrow("HUB_SIGNATURE_INVALID");
    expect(world.calls.filter((call) => call.target === "direct")).toHaveLength(0);
  });

  it.each([13, 30_000])("admits a verified binding with bounded issuance skew of %ims", async (skew) => {
    world.bindingIssuedOffsetMs = skew;
    await ownerPod.refreshEndpointFromHub(USER, world.transport());
    expect(world.admitted).toHaveLength(1);
    expect(await ownerPod.loadPinnedEndpoint(USER)).not.toBeNull();
  });

  it.each([{ issued: 30_001, expires: 86_400_000 }, { issued: -1000, expires: 0 }])(
    "refuses excessive issuance skew or expired grants before pod contact: %j", async ({ issued, expires }) => {
      world.bindingIssuedOffsetMs = issued;
      world.bindingExpiresOffsetMs = expires;
      await expect(ownerPod.refreshEndpointFromHub(USER, world.transport())).rejects.toThrow("BINDING_OWNER_OR_ENDPOINT_MISMATCH");
      expect(world.calls.filter((call) => call.target === "direct")).toHaveLength(0);
      expect(await ownerPod.loadPinnedEndpoint(USER)).toBeNull();
    },
  );

  it.each([["user_azure", true], ["gcp", false], ["anypoint", false], ["user_aws", false], ["", false]] as const)(
    "admits a hub-signed binding only for an owner-cloud home: %j -> %s", async (target, admitted) => {
      world.deploymentTarget = target;
      const refresh = ownerPod.refreshEndpointFromHub(USER, world.transport());
      await (admitted ? refresh : expect(refresh).rejects.toThrow("BINDING_OWNER_OR_ENDPOINT_MISMATCH"));
      expect(world.calls.some((call) => call.target === "direct")).toBe(admitted);
      expect((await ownerPod.loadPinnedEndpoint(USER)) !== null).toBe(admitted);
    },
  );

  it("refuses an unknown issuer key instead of accepting a signature prefix", async () => {
    world.endpoint.signature = world.endpoint.signature.replace(".kid.", ".unknown.");
    await expect(ownerPod.refreshEndpointFromHub(USER, world.transport())).rejects.toThrow("HUB_SIGNING_KEY_UNKNOWN");
    expect(world.calls.filter((call) => call.target === "direct")).toHaveLength(0);
  });

  it("requires re-admission for pins created before cryptographic verification", async () => {
    const world = new FakeWorld();
    await ownerPod.refreshEndpointFromHub(USER, world.transport());
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(ownerPod.OWNER_POD_DB_NAME);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("pins", "readwrite");
      const store = tx.objectStore("pins");
      const request = store.get(USER);
      request.onsuccess = () => {
        const record = request.result;
        delete record.endpoint.verificationVersion;
        store.put(record);
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    expect(await ownerPod.loadPinnedEndpoint(USER)).toBeNull();
    await expect(ownerPod.currentPodSession(USER, world.transport())).rejects.toThrow("ENDPOINT_NOT_PINNED");
    await ownerPod.refreshEndpointFromHub(USER, world.transport());
    expect(world.admitted).toHaveLength(2);
  });

  it.each([
    { scopes: ["pkm.read", "unauthorized.scope"] },
    { expiresAt: 1_757_500_000_000 + 25 * 3600 * 1000 },
    { version: 2 },
    { epoch: 2 },
  ])("refuses renewal outside its verified binding: %j", async (overrides) => {
    await ownerPod.refreshEndpointFromHub(USER, world.transport());
    const transport = world.transport();
    transport.direct = async (url, init) => url.endsWith("/renew")
      ? json({ session: "pst1.renewed.mac", sid: "pss_renewed", role: "app",
          scopes: ["pkm.read"], epoch: 4, version: 1,
          expiresAt: world.now + 3600 * 1000, ...overrides })
      : world.direct(url, init);
    world.now += 11.5 * 3600 * 1000;
    await expect(ownerPod.currentPodSession(USER, transport)).rejects.toMatchObject({
      code: "SESSION_BINDING_MISMATCH",
    });
  });

  it("renews directly during a hub outage without extending the grant", async () => {
    await ownerPod.refreshEndpointFromHub(USER, world.transport());
    const transport = world.transport();
    transport.hub = async () => { throw new Error("hub unavailable"); };
    transport.direct = async () => json({ session: "pst1.renewed.mac", sid: "pss_renewed",
      role: "app", scopes: ["pkm.read"], epoch: 4, version: 1,
      expiresAt: world.now + 13 * 3600 * 1000 });
    expect(await ownerPod.renewPodSession(USER, transport)).toMatchObject({
      epoch: 4, version: 1, grantExpiresAt: world.now + 24 * 3600 * 1000,
    });
  });

  it("enrols the app once with a non-extractable key and reuses the subject", async () => {
    const first = await ownerPod.ensureAppEnrollment(USER, world.transport());
    const second = await ownerPod.ensureAppEnrollment(USER, world.transport());
    expect(first).toBe("tdv_app_1");
    expect(second).toBe("tdv_app_1");
    const enrolments = world.calls.filter((c) => c.url.endsWith("/self-enroll"));
    expect(enrolments).toHaveLength(1);
    const body = JSON.parse(String(enrolments[0].init.body)) as Record<string, unknown>;
    expect(body.platform).toBe("web");
    expect(String(body.devicePublicKey)).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(JSON.stringify(body)).not.toContain("private");
  });

  it("pins the endpoint and refuses a regression or a re-key without a bump", async () => {
    const pinned = await ownerPod.refreshEndpointFromHub(USER, world.transport());
    expect(pinned.url).toBe(POD_URL);
    expect(pinned.endpointVersion).toBe(1);
    expect(await ownerPod.loadPinnedEndpoint(USER)).toMatchObject({ podKeyId: "podk_1" });

    world.endpoint = endpointBody({ podKeyId: "podk_rotated" });
    await expect(ownerPod.refreshEndpointFromHub(USER, world.transport())).rejects.toMatchObject({
      code: "ENDPOINT_CHANGED_WITHOUT_VERSION_BUMP",
    });

    world.endpoint = endpointBody({ podKeyId: "podk_rotated", endpointVersion: 2 });
    await expect(ownerPod.refreshEndpointFromHub(USER, world.transport())).rejects.toMatchObject({
      code: "BINDING_POD_KEY_MISMATCH",
    });
    expect((await ownerPod.loadPinnedEndpoint(USER))?.endpointVersion).toBe(1);

    world.endpoint = endpointBody({ endpointVersion: 0 });
    await expect(ownerPod.refreshEndpointFromHub(USER, world.transport())).rejects.toMatchObject({
      code: "ENDPOINT_MALFORMED",
    });
    expect((await ownerPod.loadPinnedEndpoint(USER))?.podKeyId).toBe("podk_1");

    world.endpoint = endpointBody({ endpointVersion: 2 });
    await ownerPod.refreshEndpointFromHub(USER, world.transport());
    world.endpoint = endpointBody({ endpointVersion: 1 });
    await expect(ownerPod.refreshEndpointFromHub(USER, world.transport())).rejects.toMatchObject({
      code: "ENDPOINT_VERSION_REGRESSION",
    });
    expect((await ownerPod.loadPinnedEndpoint(USER))?.endpointVersion).toBe(2);
  });

  it("refuses a malformed endpoint record", async () => {
    world.endpoint = endpointBody({ url: "http://plain.example" });
    await expect(ownerPod.refreshEndpointFromHub(USER, world.transport())).rejects.toMatchObject({
      code: "ENDPOINT_MALFORMED",
    });
    expect(await ownerPod.loadPinnedEndpoint(USER)).toBeNull();
  });

  it("does not pin a new address when pod admission fails", async () => {
    world.podReachable = false;
    await expect(ownerPod.refreshEndpointFromHub(USER, world.transport())).rejects.toThrow();
    expect(await ownerPod.loadPinnedEndpoint(USER)).toBeNull();
  });

  it("refuses a pod challenge that asks the app to sign another subject", async () => {
    world.challengePayload = world.challengePayload.replace("tdv_app_1", "tdv_other");
    await expect(ownerPod.refreshEndpointFromHub(USER, world.transport())).rejects.toMatchObject({
      code: "POD_CHALLENGE_MALFORMED",
    });
    expect(world.admitted).toHaveLength(0);
    expect(await ownerPod.loadPinnedEndpoint(USER)).toBeNull();
  });

  it("opens a session by proving possession of the app key in the pod's byte-exact shape", async () => {
    await ownerPod.refreshEndpointFromHub(USER, world.transport());
    const session = await ownerPod.openPodSession(USER, world.transport());

    expect(session.session.startsWith("pst1.")).toBe(true);
    expect(session.role).toBe("app");
    const admit = world.admitted[0];
    expect(admit.challengeId).toBe("psc_1");
    expect(admit.epoch).toBe(3);
    expect(admit.binding).toMatchObject({ subject_id: "tdv_app_1" });
    // The proof verifies with node's DER ECDSA over EXACTLY the payload the pod sent.
    const enrol = world.calls.find((c) => c.url.endsWith("/self-enroll"));
    const publicKey = String((JSON.parse(String(enrol!.init.body)) as { devicePublicKey: string }).devicePublicKey);
    expect(verifyDer(publicKey, world.challengePayload, String(admit.proof))).toBe(true);
    expect(verifyDer(publicKey, world.challengePayload + " ", String(admit.proof))).toBe(false);
    // The binding was issued (404 then POST), not invented.
    expect(world.calls.filter((c) => c.url.endsWith("/pod-binding")).map((c) => c.init.method)).toEqual(["GET", "POST", "GET"]);
  });

  it.each(["stale_version", "foreign_incarnation"])("recovers %s once with a fresh verified proof", async (code) => {
    world.bindingIssued = true;
    world.bindingVersion = 1;
    const transport = world.transport();
    const direct = transport.direct;
    let attempts = 0;
    let oldProof = "";
    transport.direct = async (url, init) => {
      if (url.endsWith("/session/admit")) {
        const proof = JSON.parse(String(init.body)) as Record<string, unknown>;
        if (++attempts === 1) {
          oldProof = String(proof.proof);
          expect(await ownerPod.loadPinnedEndpoint(USER)).toBeNull();
          world.rotateChallenge(code === "foreign_incarnation" ? 4 : 3);
          return json({ detail: { code } }, 403);
        }
        expect(proof.epoch).toBe(world.epoch);
        expect(verifyDer(world.appPublicKey, world.challengePayload, String(proof.proof))).toBe(true);
        expect(verifyDer(world.appPublicKey, world.challengePayload, oldProof)).toBe(false);
      }
      return direct(url, init);
    };
    await ownerPod.refreshEndpointFromHub(USER, transport);
    expect(attempts).toBe(2);
    expect(world.admitted).toHaveLength(1);
    const session = await ownerPod.currentPodSession(USER, transport);
    expect(session.version).toBe(2);
    expect(session.epoch).toBe(world.epoch);
    expect(world.calls.filter((c) => c.url.endsWith("/pod-binding") && c.init.method === "POST")).toHaveLength(1);
    expect(await ownerPod.loadPinnedEndpoint(USER)).not.toBeNull();
  });

  it.each(["stale_version", "foreign_incarnation", "revoked", "bad_signature", "transport_unknown"])("bounds retries and preserves refusal for %s", async (code) => {
    world.bindingIssued = true;
    world.bindingVersion = 1;
    const transport = world.transport();
    const direct = transport.direct;
    let attempts = 0;
    transport.direct = async (url, init) => {
      if (url.endsWith("/session/admit")) {
        attempts += 1;
        if (code === "transport_unknown") throw new TypeError("Lost admission response");
        return json({ detail: { code } }, 403);
      }
      return direct(url, init);
    };
    const expected = code === "transport_unknown" ? "Lost admission response" : `POD_ADMISSION_REFUSED:${code}`;
    await expect(ownerPod.refreshEndpointFromHub(USER, transport)).rejects.toThrow(expected);
    const recoverable = code === "stale_version" || code === "foreign_incarnation";
    expect(attempts).toBe(recoverable ? 2 : 1);
    expect(world.calls.filter((c) => c.url.endsWith("/pod-binding") && c.init.method === "POST")).toHaveLength(recoverable ? 1 : 0);
    expect(await ownerPod.loadPinnedEndpoint(USER)).toBeNull();
  });

  it.each(["hub", "pod"])("does not bypass a %s refusal during stale-grant recovery", async (refusalAt) => {
    world.bindingIssued = true;
    world.bindingVersion = 1;
    const transport = world.transport();
    const direct = transport.direct;
    const hub = transport.hub;
    let attempts = 0;
    transport.hub = (url, init) => refusalAt === "hub" && url.endsWith("/pod-binding") && init.method === "POST"
      ? Promise.resolve(json({ detail: { code: "DEVICE_REVOKED" } }, 403))
      : hub(url, init);
    transport.direct = (url, init) => {
      if (url.endsWith("/session/admit")) {
        attempts += 1;
        return Promise.resolve(json({ detail: { code: attempts === 1 ? "stale_version" : "revoked" } }, 403));
      }
      return direct(url, init);
    };
    await expect(ownerPod.refreshEndpointFromHub(USER, transport)).rejects.toThrow(
      refusalAt === "hub" ? "BINDING_UNAVAILABLE:DEVICE_REVOKED" : "POD_ADMISSION_REFUSED:revoked",
    );
    expect(attempts).toBe(refusalAt === "hub" ? 1 : 2);
    expect(await ownerPod.loadPinnedEndpoint(USER)).toBeNull();
  });

  it("refuses to dial a pod the binding does not name", async () => {
    await ownerPod.refreshEndpointFromHub(USER, world.transport());
    world.endpoint = endpointBody({ podKeyId: "podk_other", endpointVersion: 2 });
    const directCalls = world.calls.filter((c) => c.target === "direct").length;
    await expect(ownerPod.refreshEndpointFromHub(USER, world.transport())).rejects.toMatchObject({
      code: "BINDING_POD_KEY_MISMATCH",
    });
    expect(world.calls.filter((c) => c.target === "direct")).toHaveLength(directCalls);
  });

  it("reuses a live session and renews one that is close to expiry", async () => {
    await ownerPod.refreshEndpointFromHub(USER, world.transport());
    const opened = await ownerPod.openPodSession(USER, world.transport());
    const reused = await ownerPod.currentPodSession(USER, world.transport());
    expect(reused.sid).toBe(opened.sid);
    world.now = opened.expiresAt - 30 * 60 * 1000;
    world.direct = async function (this: FakeWorld, url: string, init: RequestInit) {
      this.calls.push({ target: "direct", url, init });
      expect(url).toBe(`${POD_URL}/api/one/pod/session/renew`);
      expect(String((init.headers as Record<string, string>).Authorization)).toBe(`Bearer ${opened.session}`);
      return json({ session: "pst1.eyJzaWQiOiJwc3NfMiJ9.bWFj", sid: "pss_2", role: "app", scopes: ["pkm.read"], epoch: 3, expiresAt: this.now + 12 * 3600 * 1000, version: this.bindingVersion || 1 });
    }.bind(world);
    const renewed = await ownerPod.currentPodSession(USER, world.transport());
    expect(renewed.sid).toBe("pss_2");
  });

  it("revokes at the pod first and reports delivered", async () => {
    await ownerPod.refreshEndpointFromHub(USER, world.transport());
    await ownerPod.openPodSession(USER, world.transport());
    const result = await ownerPod.revokeAtPod(USER, "tdv_mac_1", world.transport());
    expect(result).toEqual({ delivered: true, pending: null });
    expect(world.revokes[0]).toMatchObject({ subjectId: "tdv_mac_1", reason: "owner_revoked" });
    expect(world.couriered).toEqual([]);
    expect(await ownerPod.pendingRevocations(USER)).toEqual([]);
  });

  it("couriers an owner-signed intent when the pod is unreachable and reports pending", async () => {
    await ownerPod.refreshEndpointFromHub(USER, world.transport());
    await ownerPod.openPodSession(USER, world.transport());
    world.podReachable = false;

    const result = await ownerPod.revokeAtPod(USER, "tdv_mac_1", world.transport(), { atVersion: 2 });

    expect(result.delivered).toBe(false);
    expect(result.pending).toMatchObject({ subjectId: "tdv_mac_1", atVersion: 2, couriered: true });
    const couriered = world.couriered[0] as { intent: Record<string, unknown>; signature: string };
    expect(couriered.intent).toMatchObject({
      kind: "pod_tombstone_intent_v1",
      hushhId: "ha1_owner",
      subjectId: "tdv_mac_1",
      atVersion: 2,
      signerSubjectId: "tdv_app_1",
    });
    expect(Object.keys(couriered.intent).sort()).toEqual(
      ["atVersion", "hushhId", "intentId", "issuedAtMs", "kind", "signerSubjectId", "subjectId"],
    );
    const enrol = world.calls.find((c) => c.url.endsWith("/self-enroll"));
    const publicKey = String((JSON.parse(String(enrol!.init.body)) as { devicePublicKey: string }).devicePublicKey);
    expect(verifyDer(publicKey, ownerPod.canonicalJson(couriered.intent), couriered.signature)).toBe(true);
    const pending = await ownerPod.pendingRevocations(USER);
    expect(pending).toHaveLength(1);
    await ownerPod.clearPendingRevocation(USER, pending[0].intentId);
    expect(await ownerPod.pendingRevocations(USER)).toEqual([]);
  });

  it("auto-re-enrolls once when a cached browser subject was capped as TRUSTED_DEVICE_NOT_ACTIVE", async () => {
    world.deploymentTarget = "ace";
    world.hostingMode = undefined;
    const pooledUrl = "https://sandbox-edge.uat.one.hussh.ai/u/ha1_owner";
    world.endpoint = endpointBody({ url: pooledUrl, environment: "dev" });

    // Pre-enroll the browser so IndexedDB caches tdv_app_1 and its non-extractable P-256 key.
    expect(await ownerPod.ensureAppEnrollment(USER, world.transport())).toBe("tdv_app_1");
    const firstPublicKey = world.appPublicKey;
    expect(firstPublicKey).toBeTruthy();

    // First attempt hits 403 TRUSTED_DEVICE_NOT_ACTIVE (MAX_ACTIVE_WEB_BROWSERS cap),
    // resets subjectId, calls /self-enroll on the same P-256 key, and succeeds on retry.
    const baseHub = world.hub.bind(world);
    let failedOnce = false;
    world.hub = async (path, init) => {
      if (path === "/api/account/trusted-devices/tdv_app_1/pod-binding" && !failedOnce) {
        world.calls.push({ target: "hub", url: path, init });
        if (init.method === "GET") {
          return json({ detail: { code: "POD_BINDING_NOT_ISSUED" } }, 404);
        }
        failedOnce = true;
        return json({ detail: { code: "TRUSTED_DEVICE_NOT_ACTIVE" } }, 403);
      }
      if (path === "/api/account/trusted-devices/self-enroll") {
        const body = JSON.parse(String(init.body)) as { devicePublicKey: string };
        expect(body.devicePublicKey).toBe(firstPublicKey);
      }
      return baseHub(path, init);
    };

    const pinned = await ownerPod.refreshEndpointFromHub(USER, world.transport());
    expect(pinned.url).toBe(pooledUrl);
    expect(failedOnce).toBe(true);
    expect(world.calls.filter((call) => call.url === "/api/account/trusted-devices/self-enroll")).toHaveLength(2);
    expect(world.admitted).toHaveLength(1);
  });

  it("canonical JSON matches the pod's byte layout", () => {
    expect(
      ownerPod.canonicalJson({ zeta: 1, alpha: "a", nested: { b: [1, 2], a: "x" } }),
    ).toBe('{"alpha":"a","nested":{"a":"x","b":[1,2]},"zeta":1}');
  });

  it("converts a raw P1363 signature to DER with minimal integers", () => {
    const r = new Uint8Array(32).fill(0x01);
    const s = new Uint8Array(32);
    s[0] = 0x80;
    const der = ownerPod.p1363ToDer(new Uint8Array([...r, ...s]));
    expect(der[0]).toBe(0x30);
    expect(der[2]).toBe(0x02);
    expect(der[3]).toBe(32); // r has no leading zero and no high bit: 32 bytes
    expect(der[4 + 32]).toBe(0x02);
    expect(der[5 + 32]).toBe(33); // s has the high bit set: padded with 0x00
    expect(der[6 + 32]).toBe(0x00);
  });
});


it("exposes only known connection references, never raw Puppy failure details", async () => {
  const { puppyAccessError } = await import("@/lib/trusted-device/puppy-access-error");
  const { OwnerPodError } = await import("@/lib/services/owner-pod-crypto");
  expect(puppyAccessError(new OwnerPodError("HUB_SIGNATURE_INVALID", "synthetic-private-detail"), true))
    .toContain("Reference: HUB_SIGNATURE_INVALID");
  for (const error of [new Error("synthetic-private-detail"), new OwnerPodError("UNKNOWN:synthetic-private-detail")]) {
    expect(puppyAccessError(error, true)).not.toContain("synthetic-private-detail");
    expect(puppyAccessError(error, true)).not.toContain("Reference:");
  }
  expect(puppyAccessError(new Error("TRUSTED_DEVICE_UNSUPPORTED_PLATFORM"), true))
    .toBe("Update your private agent before using a Windows or Linux computer.");
});
