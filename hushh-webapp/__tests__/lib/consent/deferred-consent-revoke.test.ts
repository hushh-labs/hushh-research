import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { scheduleConsentStop } from "@/lib/consent/deferred-consent-revoke";

const feedback = vi.hoisted(() => Object.assign(vi.fn(), {
  dismiss: vi.fn(), success: vi.fn(), error: vi.fn(),
}));
vi.mock("@/lib/capacitor/native-feedback", () => ({ nativeFeedbackToast: feedback }));

function batch() {
  return {
    userId: "owner", name: "Alex", canSend: vi.fn(() => true),
    grants: [{ key: "a", send: vi.fn(async () => {}) }, { key: "b", send: vi.fn(async () => {}) }],
    onWaiting: vi.fn(), onStopped: vi.fn(), onRestore: vi.fn(), success: "Sharing stopped.",
  };
}

describe("a confirmed stop", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    publishValidatedAuthSessionOwner("owner");
  });
  afterEach(() => {
    publishValidatedAuthSessionOwner(null);
    vi.useRealTimers();
  });

  it("preserves a full window across navigation and ignores a duplicate confirmation or late Undo", async () => {
    const stop = batch();
    scheduleConsentStop(stop);
    scheduleConsentStop(stop);
    expect(feedback).toHaveBeenCalledTimes(1);
    const undo = feedback.mock.calls[0]![1].action.onClick;
    window.dispatchEvent(new Event("pagehide"));
    await vi.advanceTimersByTimeAsync(4999);
    expect(stop.grants[0]!.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    undo();
    expect(stop.onRestore).not.toHaveBeenCalled();
    expect(stop.onStopped).toHaveBeenCalledWith(["a", "b"]);
    expect(feedback.success).toHaveBeenCalledTimes(1);
    for (const grant of stop.grants) expect(grant.send).toHaveBeenCalledTimes(1);
  });

  it("restores only the failed member and releases it for a deliberate retry", async () => {
    const stop = batch();
    stop.grants[1]!.send.mockRejectedValueOnce(new Error("failed"));
    scheduleConsentStop(stop);
    await vi.advanceTimersByTimeAsync(5000);
    expect(stop.onRestore).toHaveBeenCalledWith(["b"]);
    expect(stop.onStopped).toHaveBeenCalledWith(["a"]);
    expect(feedback.error).toHaveBeenCalledTimes(1);
    expect(feedback.success).not.toHaveBeenCalled();
    scheduleConsentStop({ ...stop, grants: [stop.grants[1]!] });
    await vi.advanceTimersByTimeAsync(5000);
    expect(stop.grants[0]!.send).toHaveBeenCalledTimes(1);
    expect(stop.grants[1]!.send).toHaveBeenCalledTimes(2);
  });

  it("cancels when the owner changes even if the original account returns", async () => {
    const stop = batch();
    scheduleConsentStop(stop);
    publishValidatedAuthSessionOwner("other");
    publishValidatedAuthSessionOwner("owner");
    await vi.advanceTimersByTimeAsync(5000);
    expect(stop.onRestore).toHaveBeenCalledOnce();
    expect(feedback.dismiss).toHaveBeenCalledOnce();
    for (const grant of stop.grants) expect(grant.send).not.toHaveBeenCalled();
  });

  it("does not dispatch after the vault locks or report a successful stop", async () => {
    const stop = batch();
    scheduleConsentStop(stop);
    stop.canSend.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(stop.onRestore).toHaveBeenCalledWith(["a", "b"]);
    expect(feedback.error).toHaveBeenCalledOnce();
    expect(feedback.success).not.toHaveBeenCalled();
    for (const grant of stop.grants) expect(grant.send).not.toHaveBeenCalled();
  });
});
