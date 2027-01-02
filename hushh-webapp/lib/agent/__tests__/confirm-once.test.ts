import { expect, it, vi } from "vitest";

import { createConfirmOnce } from "@/lib/agent/confirm-once";

/** One card, whose sign-in answers only when the test says so. */
function card(once: ReturnType<typeof createConfirmOnce>) {
  const auth = Promise.withResolvers<string>();
  const state = { asked: true, busy: [] as boolean[], send: vi.fn(), onFailure: vi.fn() };
  const confirm = () => once.confirm({
    authorize: () => auth.promise, stillAsked: () => state.asked,
    onBusy: (busy) => state.busy.push(busy), send: state.send, onFailure: state.onFailure,
  });
  return { ...auth, state, confirm };
}

it("is busy from the tap itself and sends once, however often it is tapped", async () => {
  const { state, confirm, resolve } = card(createConfirmOnce());
  const first = confirm();
  expect(state.busy).toEqual([true]);
  const second = confirm();
  resolve("token");
  await Promise.all([first, second]);
  expect(state.send.mock.calls).toEqual([["token"]]);
  expect(state.busy).toEqual([true, false]);
});

it.each(["cancelled", "left behind"])("sends nothing once it was %s during a slow sign-in", async (how) => {
  const once = createConfirmOnce();
  const { state, confirm, resolve } = card(once);
  const done = confirm();
  if (how === "cancelled") once.cancel();
  else state.asked = false;
  resolve("token");
  await done;
  expect(state.send).not.toHaveBeenCalled();
  expect(state.onFailure).not.toHaveBeenCalled();
  expect(state.busy).toEqual([true, false]);
});

it("does not let a cancelled tap come back when the same card is confirmed again", async () => {
  const once = createConfirmOnce();
  const slow = card(once);
  const first = slow.confirm();
  once.cancel();
  const again = card(once);
  const second = again.confirm();
  slow.resolve("old");
  await first;
  expect(slow.state.send).not.toHaveBeenCalled();
  expect(again.state.busy).toEqual([true]);
  again.resolve("new");
  await second;
  expect(again.state.send).toHaveBeenCalledExactlyOnceWith("new");
});

it("says when sign-in failed, and can be confirmed again", async () => {
  const once = createConfirmOnce();
  const failed = card(once);
  const first = failed.confirm();
  failed.reject(new Error("offline"));
  await first;
  expect(failed.state.onFailure).toHaveBeenCalledOnce();
  expect(failed.state.send).not.toHaveBeenCalled();
  const again = card(once);
  again.resolve("token");
  await again.confirm();
  expect(again.state.send).toHaveBeenCalledOnce();
});
