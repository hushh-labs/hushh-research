import { afterEach, expect, it, vi } from "vitest";
import { afterMessagePaint } from "@/lib/direct-messages/after-message-paint";
afterEach(() => vi.unstubAllGlobals());
it("announces only after a paint opportunity and retires a stale owner", () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  const show = vi.fn(); let current = true;
  const cancel = afterMessagePaint(show, () => current);
  expect(show).not.toHaveBeenCalled(); frames.shift()!(0);
  expect(show).not.toHaveBeenCalled(); frames.shift()!(16);
  expect(show).toHaveBeenCalledOnce(); cancel();
  afterMessagePaint(show, () => current); frames.shift()!(32); current = false; frames.shift()!(48);
  expect(show).toHaveBeenCalledOnce();
});
