import { afterEach, describe, expect, it, vi } from "vitest";
import { activatePuppyWhenIdle } from "@/lib/services/pod-activation";

describe("Puppy activation after owner grant restoration", () => {
  afterEach(() => vi.useRealTimers());

  it("waits for fresh device admission while the old pod subject is revoked", async () => {
    vi.useFakeTimers();
    const status = vi.fn()
      .mockResolvedValueOnce({ inference_ready: false, state: "revoked" })
      .mockResolvedValueOnce({ inference_ready: false, state: "revoked" })
      .mockResolvedValueOnce({ inference_ready: true, state: "ready" });
    const hub = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    const activation = activatePuppyWhenIdle("tdv_mac_1", "synthetic-owner", undefined, { status, hub, isCurrent: () => true });
    await vi.advanceTimersByTimeAsync(4_000);
    await expect(activation).resolves.toBeUndefined();
    expect(hub).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenCalledTimes(3);
  });

  it("distinguishes an explicit approval requirement from other refusals", async () => {
    const status = vi.fn().mockResolvedValue({ inference_ready: false, state: "offline" });
    const hub = vi.fn().mockResolvedValue(Response.json({
      detail: { code: "PUPPY_OWNER_APPROVAL_REQUIRED" },
    }, { status: 403 }));
    await expect(activatePuppyWhenIdle("tdv_mac_1", "synthetic-owner", undefined, { status, hub, isCurrent: () => true }))
      .rejects.toThrow("PUPPY_OWNER_APPROVAL_REQUIRED");
    expect(status).toHaveBeenCalledTimes(1);
  });

  it("says when the private agent is too old for a Windows or Linux computer", async () => {
    const status = vi.fn().mockResolvedValue({ inference_ready: false, state: "offline" });
    const refuse = (code: string) => activatePuppyWhenIdle("tdv_win_1", "synthetic-owner", undefined, {
      status, isCurrent: () => true, hub: async () => Response.json({ detail: { code } }, { status: 409 }),
    });
    await expect(refuse("TRUSTED_DEVICE_UNSUPPORTED_PLATFORM")).rejects.toThrow("TRUSTED_DEVICE_UNSUPPORTED_PLATFORM");
    await expect(refuse("POD_ASSIGNMENT_CHANGED")).rejects.toThrow("PUPPY_ACTIVATION_UNAVAILABLE:409");
  });

  it("still refuses when the hub rejects the owner grant", async () => {
    const status = vi.fn().mockResolvedValue({ inference_ready: false, state: "revoked" });
    const hub = vi.fn().mockResolvedValue(new Response(null, { status: 403 }));
    await expect(activatePuppyWhenIdle("tdv_mac_1", "synthetic-owner", undefined, { status, hub, isCurrent: () => true }))
      .rejects.toThrow("PUPPY_ACTIVATION_UNAVAILABLE:403");
    expect(status).toHaveBeenCalledTimes(1);
  });
});

it("shares one device wake while allowing a catalog request to leave independently", async () => {
  const { joinPuppyActivation } = await import("@/lib/services/pod-activation");
  let finish!: () => void;
  const start = vi.fn((signal: AbortSignal) => new Promise<void>(resolve => {
    finish = resolve;
    signal.addEventListener("abort", resolve as () => void);
  }));
  const catalog = new AbortController();
  const first = joinPuppyActivation("owner:device", catalog.signal, start);
  const second = joinPuppyActivation("owner:device", undefined, start);
  catalog.abort();
  await expect(first).rejects.toMatchObject({ name: "AbortError" });
  expect(start).toHaveBeenCalledOnce();
  expect(start.mock.calls[0][0].aborted).toBe(false);
  finish();
  await second;
});

it.each(["retired", "aborted"])("never posts an obsolete wake after status resolves (%s)", async (reason) => {
  const controller = new AbortController();
  const hub = vi.fn();
  let current = true;
  const status = vi.fn(async () => {
    if (reason === "aborted") controller.abort();
    else current = false;
    return { inference_ready: false, state: "offline" };
  });
  const pending = activatePuppyWhenIdle("device", "synthetic", controller.signal, {
    status, hub, isCurrent: () => current,
  });
  if (reason === "aborted") await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  else await expect(pending).rejects.toThrow("POD_OWNER_CHANGED");
  expect(hub).not.toHaveBeenCalled();
});

it("rejects a late ready observation from a different vault epoch", async () => {
  let current = true;
  const status = vi.fn(async () => {
    current = false;
    return { inference_ready: true, state: "ready" };
  });
  await expect(activatePuppyWhenIdle("device", "synthetic", undefined, {
    status, hub: vi.fn(), isCurrent: () => current,
  })).rejects.toThrow("POD_OWNER_CHANGED");
});

it("records only real wake requests and keeps busy distinct from ready", async () => {
  const mark = vi.spyOn(performance, "mark");
  const hub = vi.fn(async () => new Response(null, { status: 403 }));
  try {
    for (const state of ["ready", "busy", "offline"]) {
      const status = async () => ({ state, inference_ready: state !== "offline" });
      const task = activatePuppyWhenIdle("device", "synthetic", undefined, {
        status, hub, isCurrent: () => true,
      });
      if (state === "ready") await task;
      else await expect(task).rejects.toThrow(state === "busy" ? "LOCAL_MODEL_OVERLOADED" : "PUPPY_ACTIVATION_UNAVAILABLE:403");
    }
    expect(mark.mock.calls.map(([name]) => name)).toEqual(["puppy.activation.requested", "puppy.activation.responded"]);
    expect(hub).toHaveBeenCalledOnce();
  } finally {
    mark.mockRestore();
  }
});
