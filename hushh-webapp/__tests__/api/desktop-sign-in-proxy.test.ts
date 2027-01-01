/** Guards that approval keeps the person's identity and that upstream failures stay private. */
import { NextRequest } from "next/server";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@/app/api/_utils/backend", () => ({ getPythonApiUrl: () => "http://hub.test" }));

import { POST as approve } from "@/app/api/auth/desktop/approve/route";
import { POST as exchange } from "@/app/api/auth/desktop/exchange/route";

const request = (body: string, headers: Record<string, string> = {}) =>
  new NextRequest("http://localhost:3000/api/auth/desktop", { method: "POST", headers, body });

afterEach(() => vi.unstubAllGlobals());

it("forwards the approval with its identity and the visitor's address", async () => {
  const upstream = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({ code: "dsc_code", expires_at: 1 }));
  vi.stubGlobal("fetch", upstream);

  const response = await approve(
    request('{"code_challenge":"c"}', { authorization: "Bearer id", "x-forwarded-for": "203.0.113.9" }),
  );

  const [url, init] = upstream.mock.calls[0]!;
  expect(url).toBe("http://hub.test/api/auth/desktop/approve");
  expect(new Headers(init.headers).get("authorization")).toBe("Bearer id");
  expect(new Headers(init.headers).get("x-forwarded-for")).toBe("203.0.113.9");
  expect(init.body).toBe('{"code_challenge":"c"}');
  expect(await response.json()).toEqual({ code: "dsc_code", expires_at: 1 });
  expect(response.headers.get("cache-control")).toContain("no-store");
});

it("keeps the hub's refusal, and hides a transport failure", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ detail: "Not Found" }, { status: 404 })));
  expect((await exchange(request("{}"))).status).toBe(404);

  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("connect 10.0.0.7 refused"); }));
  const failed = await exchange(request("{}"));
  expect(failed.status).toBe(503);
  expect(await failed.text()).not.toContain("10.0.0.7");
});
