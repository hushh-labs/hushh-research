// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ format: "v2", register: vi.fn(async () => undefined) }));
vi.mock("@/lib/pkm/memory-format", () => ({ resolveMemoryFormat: async () => mocks.format }));
vi.mock("@/lib/agent/chat-memory-owner", () => ({ ownerChatMemory: () => ({ registerSnapshot: mocks.register }) }));

import type { TranscriptItem } from "@/lib/one-voice/session-types";
import { useVoiceMemory } from "@/lib/one-voice/use-voice-memory";

const line = (id: string, role: "you" | "one", text: string): TranscriptItem => ({ id, role, text, final: true, turnId: id });
const getToken = () => "token";
const mount = (transcript: TranscriptItem[], vaultKey: string | null = "key") =>
  renderHook((props: { transcript: TranscriptItem[] }) => useVoiceMemory({ userId: "owner", vaultKey, getToken, ...props }),
    { initialProps: { transcript } });
const saved = () => (mocks.register.mock.calls as unknown as Array<[{ messages: Array<{ role: string; content: string }> }]>)
  .flatMap(([input]) => input.messages.map((message) => [message.role, message.content]));

beforeEach(() => { vi.useFakeTimers(); mocks.format = "v2"; mocks.register.mockClear(); });
afterEach(() => vi.useRealTimers());

it("saves what the owner says once it is finished, and never One's answers", async () => {
  const hook = mount([line("a", "you", "I moved")]);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(saved()).toEqual([]);
  const first = line("a", "you", "I moved to Pune");
  hook.rerender({ transcript: [first, line("b", "one", "Noted, and your bank said hello")] });
  await vi.advanceTimersByTimeAsync(0);
  expect(saved()).toEqual([["user", "I moved to Pune"]]);
  hook.rerender({ transcript: [first, line("b", "one", "Noted"), line("c", "you", "I like tea")] });
  await vi.advanceTimersByTimeAsync(8_000);
  expect(saved()).toEqual([["user", "I moved to Pune"], ["user", "I like tea"]]);
});

it("waits for the finished line even when One has already started to answer", async () => {
  const heard = { ...line("a", "you", "I moved to"), final: false };
  const hook = mount([heard, line("b", "one", "Noted")]);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(saved()).toEqual([]);
  hook.rerender({ transcript: [line("a", "you", "I moved to Pune"), line("b", "one", "Noted")] });
  await vi.advanceTimersByTimeAsync(0);
  expect(saved()).toEqual([["user", "I moved to Pune"]]);
  // A line the provider never finishes is still kept once it stops changing.
  hook.rerender({ transcript: [{ ...line("c", "you", "I like tea"), final: false }, line("d", "one", "Same")] });
  await vi.advanceTimersByTimeAsync(8_000);
  expect(saved()).toEqual([["user", "I moved to Pune"], ["user", "I like tea"]]);
});

it("does nothing for own-cloud owners or a locked vault", async () => {
  mocks.format = "v1";
  mount([line("a", "you", "I moved to Pune")]);
  mocks.format = "v1";
  await vi.advanceTimersByTimeAsync(9_000);
  mocks.format = "v2";
  mount([line("a", "you", "I moved to Pune")], null);
  await vi.advanceTimersByTimeAsync(9_000);
  expect(saved()).toEqual([]);
});
