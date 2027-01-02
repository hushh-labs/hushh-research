import { describe, expect, it, vi } from "vitest";

vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => false } }));

import { consumePuppyPodStream } from "@/lib/services/puppy-pod-stream";
import { NATIVE_REJOIN_DELAYS_MS } from "@/lib/services/stream-rejoin-timing";

/**
 * The browser half of real-time Puppy streaming.
 *
 * The pod writes one SSE frame per relay delta. These tests hold the stream
 * open between frames and assert that each delta reaches the panel before the
 * next arrives, so a regression to "render at the end" fails here rather than
 * as a ten-second blank bubble on a live turn.
 */
function frame(event: string, data: unknown): Uint8Array {
  return new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function heldStream() {
  let push!: (chunk: Uint8Array) => void;
  let end!: () => void;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      push = (chunk) => controller.enqueue(chunk);
      end = () => controller.close();
    },
  });
  return { response: new Response(body), push: (chunk: Uint8Array) => push(chunk), end: () => end() };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("Puppy pod stream consumer", () => {
  it("hands each token to the panel as it arrives, not at the end", async () => {
    const stream = heldStream();
    const tokens: string[] = [];
    const pending = consumePuppyPodStream({
      open: async () => stream.response,
      onToken: (text) => tokens.push(text),
    });

    stream.push(frame("token", { text: "Hello" }));
    await flush();
    expect(tokens).toEqual(["Hello"]);

    stream.push(frame("token", { text: " there" }));
    await flush();
    expect(tokens).toEqual(["Hello", " there"]);

    stream.push(frame("done", { model: "google/gemma-4-12b", modelReported: true }));
    await expect(pending).resolves.toMatchObject({ model: "google/gemma-4-12b", modelReported: true });
  });

  it("streams the thinking trail separately and never into the answer", async () => {
    const stream = heldStream();
    const tokens: string[] = [];
    const thinking: string[] = [];
    const pending = consumePuppyPodStream({
      open: async () => stream.response,
      onToken: (text) => tokens.push(text),
      onThinking: (text) => thinking.push(text),
    });

    stream.push(frame("thinking", { text: "The user asks " }));
    await flush();
    expect(thinking).toEqual(["The user asks "]);
    expect(tokens).toEqual([]);

    stream.push(frame("thinking", { text: "a sum." }));
    stream.push(frame("token", { text: "391" }));
    stream.push(frame("done", { model: "m", modelReported: false }));
    await pending;
    expect(thinking.join("")).toBe("The user asks a sum.");
    expect(tokens).toEqual(["391"]);
  });

  it("refuses a malformed thinking frame instead of rendering it", async () => {
    const stream = heldStream();
    const pending = consumePuppyPodStream({
      open: async () => stream.response,
      onToken: () => undefined,
      onThinking: () => undefined,
    });
    stream.push(frame("thinking", { text: 42 }));
    await expect(pending).rejects.toThrow("PUPPY_STREAM_INVALID");
  });
});

it("sends a saved revision without browser history or vault material and returns the commit receipt", async () => {
  const { streamDirectPuppyTurn } = await import("@/lib/services/puppy-pod-stream");
  const stream = heldStream();
  const conversation = { id: "thread", revision: 5, title: "Synthetic" };
  const open = vi.fn(async (_body: string) => stream.response);
  const result = streamDirectPuppyTurn({
    hushhId: "pod", puppyDeviceId: "mac", conversationId: "thread", message: "continue",
    history: [{ role: "assistant", content: "do not replay" }],
    saved: { owner: { ownerId: "owner", vaultKey: "local key", epoch: 1 }, revision: 4 },
    onToken: vi.fn(),
  }, { open, stop: async () => true });
  stream.push(frame("done", { model: "qwen", modelReported: true, conversation }));
  await expect(result).resolves.toMatchObject({ conversation });
  expect(JSON.parse(open.mock.calls[0][0])).toEqual({
    conversationId: "thread", puppyDeviceId: "mac", puppyThreadRevision: 4,
    runtimeProvider: "puppy", message: "continue",
  });
});

it("rejoins after the last complete frame without resending the question", async () => {
  const { streamDirectPuppyTurn } = await import("@/lib/services/puppy-pod-stream");
  const first = heldStream();
  const second = heldStream();
  const open = vi.fn(async (_body: string, _signal: AbortSignal, _id: string, dispatch: () => void) => {
    dispatch();
    return first.response;
  });
  const rejoin = vi.fn(async () => second.response);
  const onToken = vi.fn();
  const result = streamDirectPuppyTurn({
    hushhId: "pod", puppyDeviceId: "computer", conversationId: "thread", message: "hello",
    history: [], onToken,
  }, { open, rejoin, stop: async () => false });
  first.push(frame("thinking", { text: "thinking" }));
  first.push(frame("token", { text: "one" }));
  first.push(frame("token", { text: "two" }).slice(0, 10));
  first.end();
  second.push(frame("token", { text: "two" }));
  second.push(frame("done", { model: "local", modelReported: true }));
  await expect(result).resolves.toMatchObject({ model: "local" });
  expect(open).toHaveBeenCalledOnce();
  expect(rejoin).toHaveBeenCalledWith(open.mock.calls[0][2], 2, expect.anything());
  expect(onToken.mock.calls).toEqual([["one"], ["two"]]);
});

it("detaches a closed view without sending Stop", async () => {
  const { PUPPY_VIEW_CLOSED } = await import("@/lib/services/puppy-pod-stream");
  const controller = new AbortController();
  const cancel = vi.fn(async () => true);
  const pending = consumePuppyPodStream({
    signal: controller.signal, open: async () => heldStream().response, onToken: vi.fn(), cancel,
  });
  await flush();
  controller.abort(PUPPY_VIEW_CLOSED);
  await expect(pending).rejects.toBe(PUPPY_VIEW_CLOSED);
  expect(cancel).not.toHaveBeenCalled();
});

it("resumes a silent phone stream on foreground without another model call", async () => {
  const first = heldStream();
  const second = heldStream();
  const open = vi.fn(async (_signal: AbortSignal, dispatch: () => void) => {
    dispatch();
    return first.response;
  });
  const rejoin = vi.fn(async () => second.response);
  const pending = consumePuppyPodStream({ open, rejoin, onToken: vi.fn() });
  await flush();
  document.dispatchEvent(new Event("visibilitychange"));
  await flush();
  expect(rejoin).not.toHaveBeenCalled(); // Heard from just now, so it is left alone.
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 20_000);
  document.dispatchEvent(new Event("visibilitychange"));
  now.mockRestore();
  second.push(frame("done", { model: "local", modelReported: true }));
  await expect(pending).resolves.toMatchObject({ model: "local" });
  expect(open).toHaveBeenCalledOnce();
  expect(rejoin).toHaveBeenCalledWith(0, expect.anything());
});

it("gets every try again after each drop, however often the phone loses its connection", async () => {
  const drops = NATIVE_REJOIN_DELAYS_MS.length + 2;
  const answer = (text: string) => {
    const stream = heldStream();
    stream.push(frame("token", { text }));
    stream.end();
    return stream.response;
  };
  let joins = 0;
  const rejoin = vi.fn(async () => {
    if (++joins <= drops) return answer(String(joins));
    const last = heldStream();
    last.push(frame("done", { model: "local", modelReported: true }));
    return last.response;
  });
  const onToken = vi.fn();
  await expect(consumePuppyPodStream({
    open: async (_signal, dispatch) => { dispatch(); return answer("0"); }, rejoin, onToken,
  })).resolves.toMatchObject({ model: "local" });
  expect(onToken).toHaveBeenCalledTimes(drops + 1);
});

it.each([
  ["restarts", [503, 404]],
  ["is older and can't rejoin", [405]],
])("ends a half reply as failed, and never asks again, when the agent %s", async (_why, statuses) => {
  const first = heldStream();
  const open = vi.fn(async (_signal: AbortSignal, dispatch: () => void) => {
    dispatch();
    return first.response;
  });
  const answers = [...statuses];
  const rejoin = vi.fn(async () => new Response(null, { status: answers.shift() }));
  const onToken = vi.fn();
  const pending = consumePuppyPodStream({ open, rejoin, onToken });
  first.push(frame("token", { text: "Half a" }));
  first.end();
  await expect(pending).rejects.toThrow("PUPPY_STREAM_INTERRUPTED");
  expect(open).toHaveBeenCalledOnce();
  expect(rejoin).toHaveBeenCalledTimes(statuses.length);
  expect(onToken.mock.calls).toEqual([["Half a"]]);
});
