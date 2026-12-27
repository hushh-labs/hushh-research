import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { fetchRepeatableRead, REPEAT_READ_AFTER_MS } from "@/app/api/_utils/repeatable-read";

vi.mock("@/app/api/_utils/backend", () => ({ getPythonApiUrl: () => "http://backend.test" }));

/** A try bound to an instance that is still starting: silent until aborted. */
function stuck(signals: AbortSignal[]) {
  return (_url: unknown, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init!.signal!;
      signals.push(signal);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.restoreAllMocks();
  vi.resetModules();
});
afterEach(() => vi.useRealTimers());

const open = () => ({ method: "GET", signal: new AbortController().signal });

describe("fetchRepeatableRead", () => {
  it("sends one request when the answer is on time", async () => {
    const upstream = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ ok: 1 }));
    expect((await fetchRepeatableRead("http://backend.test/a", open())).status).toBe(200);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("asks once more, takes that answer and drops the stuck try", async () => {
    const signals: AbortSignal[] = [];
    const upstream = vi.spyOn(globalThis, "fetch").mockImplementationOnce(stuck(signals)).mockResolvedValueOnce(Response.json({ from: "free" }));
    const answer = fetchRepeatableRead("http://backend.test/a", open());
    await vi.advanceTimersByTimeAsync(REPEAT_READ_AFTER_MS - 1);
    expect(upstream).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await (await answer).json()).toEqual({ from: "free" });
    expect(signals[0]!.aborted).toBe(true);
  });

  it("lets a first try that is only slow win, and never sends a third", async () => {
    const signals: AbortSignal[] = [];
    let finish: (value: Response) => void = () => undefined;
    const upstream = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }))
      .mockImplementation(stuck(signals));
    const answer = fetchRepeatableRead("http://backend.test/a", open());
    await vi.advanceTimersByTimeAsync(REPEAT_READ_AFTER_MS * 3);
    finish(Response.json({ from: "slow" }));
    expect(await (await answer).json()).toEqual({ from: "slow" });
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(signals[0]!.aborted).toBe(true);
  });

  it("still fails at once when the backend refuses the connection", async () => {
    const upstream = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("refused"));
    await expect(fetchRepeatableRead("http://backend.test/a", open())).rejects.toThrow("refused");
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("ends both tries at the caller's deadline with the caller's reason", async () => {
    const signals: AbortSignal[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(stuck(signals));
    const deadline = new AbortController();
    const answer = fetchRepeatableRead("http://backend.test/a", { method: "GET", signal: deadline.signal });
    const failed = expect(answer).rejects.toMatchObject({ name: "TimeoutError" });
    await vi.advanceTimersByTimeAsync(REPEAT_READ_AFTER_MS);
    deadline.abort(new DOMException("too long", "TimeoutError"));
    await failed;
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
  });
});

type Handler = (request: NextRequest, props: { params: Promise<{ path: string[] }> }) => Promise<Response>;
const call = (handler: Handler, base: string, path: string, method = "GET") =>
  handler(
    new NextRequest(`http://localhost:3000/api/${base}/${path}`, {
      method,
      headers: { Authorization: "Bearer owner-fixture", "Content-Type": "application/json" },
      ...(method === "GET" ? {} : { body: "{}" }),
    }),
    { params: Promise.resolve({ path: path.split("/") }) },
  );

describe("page-load reads bound to a starting instance", () => {
  it.each([
    ["one", "location/state"],
    ["one", "location/circles"],
    ["one", "connections/requests"],
    ["one", "feed/unread-count"],
    ["account", "trusted-devices"],
    ["pkm", "domain-data/user-1/identity"],
  ])("recovers /api/%s/%s", async (base, path) => {
    const route = base === "one" ? await import("@/app/api/one/[...path]/route")
      : base === "account" ? await import("@/app/api/account/[...path]/route")
        : await import("@/app/api/pkm/[...path]/route");
    vi.spyOn(globalThis, "fetch").mockImplementationOnce(stuck([])).mockResolvedValueOnce(Response.json({ fine: true }));
    const answer = call(route.GET as Handler, base, path);
    await vi.advanceTimersByTimeAsync(REPEAT_READ_AFTER_MS);
    const response = await answer;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ fine: true });
  });

  it("shows the real pending requests instead of an empty list", async () => {
    const { GET } = await import("@/app/api/consent/pending/route");
    vi.spyOn(globalThis, "fetch").mockImplementationOnce(stuck([])).mockResolvedValueOnce(Response.json({ pending: [{ id: "r1" }] }));
    const answer = GET(new NextRequest("http://localhost:3000/api/consent/pending?userId=user-1", { headers: { Authorization: "Bearer owner-fixture" } }));
    await vi.advanceTimersByTimeAsync(REPEAT_READ_AFTER_MS);
    expect(await (await answer).json()).toEqual({ pending: [{ id: "r1" }] });
  });

  it.each([
    ["POST", "location/state"],
    ["GET", "answer-requests/abc/shared-object"],
    ["GET", "personal-agent/status"],
  ])("never repeats %s %s", async (method, path) => {
    const route = await import("@/app/api/one/[...path]/route");
    const upstream = vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise(() => undefined));
    void call(route[method as "GET" | "POST"] as Handler, "one", path, method);
    await vi.advanceTimersByTimeAsync(REPEAT_READ_AFTER_MS * 5);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("never repeats a memory metadata read, which can settle an upgrade", async () => {
    const { GET } = await import("@/app/api/pkm/[...path]/route");
    const upstream = vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise(() => undefined));
    void call(GET as Handler, "pkm", "metadata/user-1");
    await vi.advanceTimersByTimeAsync(REPEAT_READ_AFTER_MS * 5);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("reports an unanswered memory read as a timeout, not a server fault", async () => {
    const { GET } = await import("@/app/api/pkm/[...path]/route");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new DOMException("too long", "TimeoutError"));
    expect((await call(GET as Handler, "pkm", "domain-data/user-1/identity")).status).toBe(504);
  });
});
