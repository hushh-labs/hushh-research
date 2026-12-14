import { act, cleanup, renderHook } from "@testing-library/react";
import type { User } from "firebase/auth";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  recordPresence: vi.fn(),
  native: vi.fn(),
  addListener: vi.fn(),
  getState: vi.fn(),
  remove: vi.fn(),
}));

vi.mock("@/lib/services/referral-service", () => ({
  ReferralService: { recordPresence: mocks.recordPresence },
}));
vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: mocks.native } }));
vi.mock("@capacitor/app", () => ({
  App: { addListener: mocks.addListener, getState: mocks.getState },
}));

import { useReferralPresence } from "@/lib/referral/use-referral-presence";
import { notifyReferralPresenceEligibilityChanged } from "@/lib/referral/presence-eligibility-events";
import { publishValidatedAuthSessionOwner, publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";

const RECORDED = {
  status: "recorded", credited_seconds: 0, required_seconds: 900,
  qualified_by_presence: false,
};

let visibility: DocumentVisibilityState;
let nativeStateChange: ((state: { isActive: boolean }) => void) | undefined;

function user(uid = "owner-a") {
  return { uid, getIdToken: vi.fn().mockResolvedValue(`${uid}-token`) } as unknown as User;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function flush() {
  await act(async () => {
    await import("@capacitor/app");
    for (let index = 0; index < 8; index++) await Promise.resolve();
  });
}

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

function setVisible(value: DocumentVisibilityState) {
  act(() => {
    visibility = value;
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.clearAllMocks();
  publishValidatedAuthSessionPrincipal({ firebaseUid: "owner-a", ownerId: "owner-a", accountGeneration: 0 });
  visibility = "visible";
  nativeStateChange = undefined;
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  mocks.native.mockReturnValue(false);
  mocks.recordPresence.mockReset().mockResolvedValue(RECORDED);
  mocks.remove.mockReset().mockResolvedValue(undefined);
  mocks.getState.mockReset().mockResolvedValue({ isActive: true });
  mocks.addListener.mockReset().mockImplementation(async (_event, callback) => {
    nativeStateChange = callback;
    return { remove: mocks.remove };
  });
});

afterEach(async () => {
  cleanup();
  await flush();
  publishValidatedAuthSessionOwner(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("useReferralPresence", () => {
  it.each(["read_only", "preparation_only", "bounded_mutation"])(
    "does not record ambient activity in a %s reviewer session",
    async reviewerMutationPolicy => {
      vi.stubGlobal("__HUSHH_NATIVE_TEST__", {
        enabled: true, autoReviewerLogin: true, reviewerMutationPolicy,
      });
      const owner = user();
      renderHook(() => useReferralPresence(owner));
      await advance(300_000);
      expect(owner.getIdToken).not.toHaveBeenCalled();
      expect(mocks.recordPresence).not.toHaveBeenCalled();
    },
  );

  it("keeps normal owner reporting when reviewer automation is disabled", async () => {
    vi.stubGlobal("__HUSHH_NATIVE_TEST__", {
      enabled: false, autoReviewerLogin: true, reviewerMutationPolicy: "read_only",
    });
    renderHook(() => useReferralPresence(user()));
    await flush();
    expect(mocks.recordPresence).toHaveBeenCalledTimes(1);
  });

  it("does not create a reporter without an authenticated owner", async () => {
    renderHook(() => useReferralPresence(null));
    await advance(300_000);
    expect(mocks.recordPresence).not.toHaveBeenCalled();
  });

  it.each(["missing", "owner-only", "foreign"])("waits for canonical principal admission after a %s identity", async identity => {
    publishValidatedAuthSessionOwner(identity === "owner-only" ? "owner-a" : null);
    if (identity === "foreign") {
      publishValidatedAuthSessionPrincipal({ firebaseUid: "owner-b", ownerId: "owner-b", accountGeneration: 0 });
    }
    const owner = user();
    renderHook(() => useReferralPresence(owner));
    await advance(300_000);
    expect(owner.getIdToken).not.toHaveBeenCalled();
    expect(mocks.recordPresence).not.toHaveBeenCalled();

    act(() => {
      publishValidatedAuthSessionPrincipal({ firebaseUid: "owner-a", ownerId: "owner-a", accountGeneration: 0 });
    });
    await flush();
    expect(mocks.recordPresence).toHaveBeenCalledTimes(1);
    expect(mocks.recordPresence.mock.calls[0][0]).toMatchObject({ idToken: "owner-a-token", sequence: 0 });
    await advance(30_000);
    expect(mocks.recordPresence).toHaveBeenCalledTimes(2);
  });

  it("leaves the app usable when the browser cannot create a presence session", async () => {
    vi.stubGlobal("crypto", undefined);
    const owner = user();
    expect(() => renderHook(() => useReferralPresence(owner))).not.toThrow();
    await advance(60_000);
    expect(mocks.recordPresence).not.toHaveBeenCalled();
  });

  it("keeps thirty-second request cadence despite nonzero response latency", async () => {
    mocks.recordPresence.mockImplementation(() => new Promise(resolve => {
      window.setTimeout(() => resolve(RECORDED), 1_500);
    }));
    const owner = user();
    renderHook(() => useReferralPresence(owner));
    await flush();
    await advance(1_500);
    await advance(28_500);
    expect(mocks.recordPresence).toHaveBeenCalledTimes(2);
    await advance(30_000);
    expect(mocks.recordPresence).toHaveBeenCalledTimes(3);
    await advance(1_500);
  });

  it("reports only trusted new interactions and lets the server calculate elapsed time", async () => {
    const added = vi.spyOn(window, "addEventListener");
    renderHook(() => useReferralPresence(user()));
    await flush();
    expect(mocks.recordPresence).toHaveBeenCalledTimes(1);
    const first = mocks.recordPresence.mock.calls[0][0];
    expect(first).toMatchObject({ idToken: "owner-a-token", sequence: 0, foreground: true, recent_interaction: false });

    // Synthetic dispatches cannot manufacture engagement.
    act(() => { window.dispatchEvent(new Event("pointerdown")); });
    await advance(30_000);
    expect(mocks.recordPresence.mock.calls[1][0].recent_interaction).toBe(false);
    const listener = added.mock.calls.find(([event]) => event === "pointerdown")![1] as EventListener;
    act(() => { listener({ isTrusted: true } as Event); });
    await advance(30_000);
    expect(mocks.recordPresence.mock.calls[2][0]).toMatchObject({
      client_session_id: first.client_session_id, sequence: 2, recent_interaction: true,
    });
    await advance(30_000);
    expect(mocks.recordPresence.mock.calls[3][0].recent_interaction).toBe(false);
    expect(Object.keys(first).sort()).toEqual([
      "client_session_id", "foreground", "idToken", "recent_interaction", "sequence",
    ]);
  });

  it("retires hidden time into a new session rather than crediting the background gap", async () => {
    const owner = user();
    renderHook(() => useReferralPresence(owner));
    await flush();
    const first = mocks.recordPresence.mock.calls[0][0];
    setVisible("hidden");
    await advance(90_000);
    expect(mocks.recordPresence).toHaveBeenCalledTimes(1);
    setVisible("visible");
    await flush();
    expect(mocks.recordPresence).toHaveBeenCalledTimes(2);
    const resumed = mocks.recordPresence.mock.calls[1][0];
    expect(resumed.client_session_id).not.toBe(first.client_session_id);
    expect(resumed).toMatchObject({ sequence: 0, recent_interaction: false });
  });

  it("does not overlap reports or post a token that resolves after owner retirement", async () => {
    const token = deferred<string>();
    const owner = user();
    vi.mocked(owner.getIdToken).mockReturnValue(token.promise);
    const hook = renderHook(() => useReferralPresence(owner));
    await advance(90_000);
    expect(owner.getIdToken).toHaveBeenCalledTimes(1);
    hook.unmount();
    await act(async () => { token.resolve("retired-token"); });
    expect(mocks.recordPresence).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores an old owner's response when a new owner signs in", async () => {
    const oldResponse = deferred<typeof RECORDED>();
    mocks.recordPresence.mockReturnValueOnce(oldResponse.promise);
    const ownerA = user("owner-a");
    const ownerB = user("owner-b");
    const hook = renderHook(({ owner }) => useReferralPresence(owner), { initialProps: { owner: ownerA } });
    await flush();
    act(() => {
      publishValidatedAuthSessionPrincipal({ firebaseUid: "owner-b", ownerId: "owner-b", accountGeneration: 0 });
    });
    hook.rerender({ owner: ownerB });
    await flush();
    await act(async () => { oldResponse.resolve({ ...RECORDED, qualified_by_presence: true }); });
    await advance(30_000);
    expect(mocks.recordPresence.mock.calls.map(([request]) => request.idToken)).toEqual([
      "owner-a-token", "owner-b-token", "owner-b-token",
    ]);
  });

  it("discards a token obtained before principal withdrawal and recovers on readmission", async () => {
    const token = deferred<string>();
    const owner = user();
    vi.mocked(owner.getIdToken).mockReturnValueOnce(token.promise);
    renderHook(() => useReferralPresence(owner));
    await flush();
    act(() => { publishValidatedAuthSessionOwner(null); });
    await act(async () => { token.resolve("withdrawn-token"); });
    await advance(60_000);
    expect(mocks.recordPresence).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    act(() => {
      publishValidatedAuthSessionPrincipal({ firebaseUid: "owner-a", ownerId: `acct_${"a".repeat(32)}`, accountGeneration: 1 });
    });
    await flush();
    expect(mocks.recordPresence).toHaveBeenCalledTimes(1);
    expect(mocks.recordPresence.mock.calls[0][0]).toMatchObject({ idToken: "owner-a-token", sequence: 0 });
  });

  it("ignores old qualification and starts a fresh session when the application owner is replaced", async () => {
    const oldResponse = deferred<typeof RECORDED>();
    mocks.recordPresence.mockReturnValueOnce(oldResponse.promise);
    const owner = user();
    renderHook(() => useReferralPresence(owner));
    await flush();
    const first = mocks.recordPresence.mock.calls[0][0];
    act(() => {
      publishValidatedAuthSessionPrincipal({ firebaseUid: "owner-a", ownerId: `acct_${"a".repeat(32)}`, accountGeneration: 1 });
    });
    expect(mocks.recordPresence).toHaveBeenCalledTimes(1);
    await act(async () => { oldResponse.resolve({ ...RECORDED, qualified_by_presence: true }); });
    await flush();
    expect(mocks.recordPresence).toHaveBeenCalledTimes(2);
    const replacement = mocks.recordPresence.mock.calls[1][0];
    expect(replacement.client_session_id).not.toBe(first.client_session_id);
    expect(replacement.sequence).toBe(0);
    await advance(30_000);
    expect(mocks.recordPresence).toHaveBeenCalledTimes(3);
  });

  it.each(["not_referred", "not_eligible", "outside_window", "session_limit"])(
    "backs off when the server reports %s", async status => {
      mocks.recordPresence.mockResolvedValue({ ...RECORDED, status });
      const owner = user();
      renderHook(() => useReferralPresence(owner));
      await flush();
      await advance(299_999);
      expect(mocks.recordPresence).toHaveBeenCalledTimes(1);
      await advance(1);
      expect(mocks.recordPresence).toHaveBeenCalledTimes(2);
    },
  );

  it("waits after a failed request and stops reporting once the server confirms qualification", async () => {
    mocks.recordPresence.mockRejectedValueOnce(new Error("unavailable"));
    mocks.recordPresence.mockResolvedValue({ ...RECORDED, qualified_by_presence: true });
    const owner = user();
    renderHook(() => useReferralPresence(owner));
    await flush();
    await advance(30_000);
    expect(mocks.recordPresence).toHaveBeenCalledTimes(1);
    await advance(30_000);
    expect(mocks.recordPresence).toHaveBeenCalledTimes(2);
    act(() => { window.dispatchEvent(new Event("online")); });
    await advance(300_000);
    expect(mocks.recordPresence).toHaveBeenCalledTimes(2);
  });

  it("checks initial native state and rotates the session after a native background interval", async () => {
    mocks.native.mockReturnValue(true);
    mocks.getState.mockResolvedValue({ isActive: false });
    const owner = user();
    const hook = renderHook(() => useReferralPresence(owner));
    await flush();
    expect(mocks.recordPresence).not.toHaveBeenCalled();
    act(() => { nativeStateChange!({ isActive: true }); });
    await flush();
    const first = mocks.recordPresence.mock.calls[0][0];
    act(() => { nativeStateChange!({ isActive: false }); });
    await advance(60_000);
    expect(mocks.recordPresence).toHaveBeenCalledTimes(1);
    act(() => { nativeStateChange!({ isActive: true }); });
    await flush();
    expect(mocks.recordPresence.mock.calls[1][0]).toMatchObject({ sequence: 0, recent_interaction: false });
    expect(mocks.recordPresence.mock.calls[1][0].client_session_id).not.toBe(first.client_session_id);
    hook.unmount();
    await flush();
    expect(mocks.remove).toHaveBeenCalledTimes(1);
  });

  it("does not replace a newer native background event with stale initial state", async () => {
    mocks.native.mockReturnValue(true);
    const state = deferred<{ isActive: boolean }>();
    mocks.getState.mockReturnValue(state.promise);
    const owner = user();
    renderHook(() => useReferralPresence(owner));
    await flush();
    act(() => { nativeStateChange!({ isActive: false }); });
    await act(async () => { state.resolve({ isActive: true }); });
    await advance(30_000);
    expect(mocks.recordPresence).not.toHaveBeenCalled();
  });

  it.each(["listener", "state"])("fails closed when native %s setup fails", async failure => {
    mocks.native.mockReturnValue(true);
    if (failure === "listener") mocks.addListener.mockRejectedValue(new Error("unavailable"));
    else mocks.getState.mockRejectedValue(new Error("unavailable"));
    const owner = user();
    renderHook(() => useReferralPresence(owner));
    await flush();
    await advance(60_000);
    expect(mocks.recordPresence).not.toHaveBeenCalled();
  });

  it("releases a registered native listener even when its initial-state read never settles", async () => {
    mocks.native.mockReturnValue(true);
    mocks.getState.mockReturnValue(new Promise(() => {}));
    const owner = user();
    const hook = renderHook(() => useReferralPresence(owner));
    await flush();
    hook.unmount();
    await flush();
    expect(mocks.remove).toHaveBeenCalledTimes(1);
  });

  it("recovers from an unavailable native state read only after a fresh native foreground event", async () => {
    mocks.native.mockReturnValue(true);
    mocks.getState.mockRejectedValue(new Error("temporarily unavailable"));
    const owner = user();
    renderHook(() => useReferralPresence(owner));
    await flush();
    await advance(60_000);
    expect(mocks.recordPresence).not.toHaveBeenCalled();
    act(() => { nativeStateChange!({ isActive: true }); });
    await flush();
    expect(mocks.recordPresence).toHaveBeenCalledTimes(1);
    expect(mocks.recordPresence.mock.calls[0][0]).toMatchObject({ sequence: 0, foreground: true, recent_interaction: false });
  });

  it.each(["not_referred", "not_eligible"])(
    "starts fresh server presence immediately when persisted eligibility changes after %s", async status => {
      mocks.recordPresence.mockResolvedValueOnce({ ...RECORDED, status });
      const owner = user();
      renderHook(() => useReferralPresence(owner));
      await flush();
      const before = mocks.recordPresence.mock.calls[0][0];
      await advance(1_000);
      act(() => { notifyReferralPresenceEligibilityChanged("owner-a"); });
      await flush();
      expect(mocks.recordPresence).toHaveBeenCalledTimes(2);
      const fresh = mocks.recordPresence.mock.calls[1][0];
      expect(fresh).toMatchObject({ sequence: 0, foreground: true, recent_interaction: false });
      expect(fresh.client_session_id).not.toBe(before.client_session_id);
      await advance(29_000);
      expect(mocks.recordPresence).toHaveBeenCalledTimes(2);
      await advance(30_000);
      expect(mocks.recordPresence.mock.calls[2][0]).toMatchObject({ client_session_id: fresh.client_session_id, sequence: 1 });
    },
  );

  it("coalesces eligibility changes behind an in-flight probe and bypasses its stale backoff", async () => {
    const pending = deferred<typeof RECORDED>();
    mocks.recordPresence.mockReturnValueOnce(pending.promise);
    const owner = user();
    renderHook(() => useReferralPresence(owner));
    await flush();
    act(() => {
      notifyReferralPresenceEligibilityChanged("owner-a");
      notifyReferralPresenceEligibilityChanged("owner-a");
    });
    expect(mocks.recordPresence).toHaveBeenCalledTimes(1);
    await act(async () => { pending.resolve({ ...RECORDED, status: "not_referred" }); });
    await flush();
    expect(mocks.recordPresence).toHaveBeenCalledTimes(2);
    expect(mocks.recordPresence.mock.calls[1][0].sequence).toBe(0);
  });

  it("ignores another owner's eligibility change and releases the observer on cleanup", async () => {
    mocks.recordPresence.mockResolvedValue({ ...RECORDED, status: "not_referred" });
    const owner = user();
    const hook = renderHook(() => useReferralPresence(owner));
    await flush();
    act(() => { notifyReferralPresenceEligibilityChanged("owner-b"); });
    await flush();
    expect(mocks.recordPresence).toHaveBeenCalledTimes(1);
    hook.unmount();
    act(() => {
      notifyReferralPresenceEligibilityChanged("owner-a");
      publishValidatedAuthSessionPrincipal({ firebaseUid: "owner-a", ownerId: `acct_${"a".repeat(32)}`, accountGeneration: 1 });
    });
    await flush();
    expect(mocks.recordPresence).toHaveBeenCalledTimes(1);
  });

  it("matches the current application owner rather than a retired Firebase-alias owner", async () => {
    const ownerId = `acct_${"a".repeat(32)}`;
    publishValidatedAuthSessionPrincipal({ firebaseUid: "owner-a", ownerId, accountGeneration: 1 });
    mocks.recordPresence.mockResolvedValue({ ...RECORDED, status: "not_referred" });
    const owner = user();
    renderHook(() => useReferralPresence(owner));
    await flush();
    act(() => { notifyReferralPresenceEligibilityChanged("owner-a"); });
    await flush();
    expect(mocks.recordPresence).toHaveBeenCalledTimes(1);
    act(() => { notifyReferralPresenceEligibilityChanged(ownerId); });
    await flush();
    expect(mocks.recordPresence).toHaveBeenCalledTimes(2);
  });
});
