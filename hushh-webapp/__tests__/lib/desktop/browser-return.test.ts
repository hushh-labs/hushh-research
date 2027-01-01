import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";

import { proxy } from "@/proxy";

const ORIGIN = "https://one.hussh.ai";
const KEY = "k".repeat(43);
const GMAIL = "/one/profile/gmail/oauth/return";
const DRIVE = "/one/profile/connectors/oauth/return";
const STATE = "eyJ1Ijoi+a/b=.c0ffee";

function open(params: Record<string, string> = {}, headers: Record<string, string> = {}) {
  const query = new URLSearchParams({
    back: GMAIL, match: new URLSearchParams({ state: STATE }).toString(), port: "49152", key: KEY, ...params,
  });
  return proxy(new NextRequest(`${ORIGIN}/desktop/open?${query}`, { headers: { "sec-fetch-site": "none", ...headers } }));
}

function returned(path: string, query: Record<string, string>, cookie?: string) {
  return proxy(new NextRequest(`${ORIGIN}${path}?${new URLSearchParams(query)}`, cookie ? { headers: { cookie } } : {}));
}

const backToApp = (response: Response) => response.headers.get("refresh")?.replace(/^2;url=/, "") ?? "";
const cookieFrom = (response: Response) => response.headers.get("set-cookie")!.split(";")[0]!;

describe("desktop app return", () => {
  it("remembers one return and goes back to the app before leaving for the provider", () => {
    const response = open();
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`http://127.0.0.1:49152/go?key=${KEY}`);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const cookie = response.headers.get("set-cookie")!;
    expect(cookie).toContain(`Path=${GMAIL}`);
    expect(cookie).toContain("Max-Age=900");
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/Secure/i);
    expect(cookie).toMatch(/SameSite=lax/i);
  });

  it("sends the matching return to the app once, with its query untouched", () => {
    const response = returned(GMAIL, { code: "4/0A b&c", state: STATE }, cookieFrom(open()));
    expect(response.status).toBe(200);
    const target = new URL(backToApp(response));
    expect(target.origin).toBe("http://127.0.0.1:49152");
    expect(target.pathname).toBe("/return");
    expect(target.searchParams.get("key")).toBe(KEY);
    const back = new URL(target.searchParams.get("to")!, ORIGIN);
    expect(back.pathname).toBe(GMAIL);
    expect(Object.fromEntries(back.searchParams)).toEqual({ code: "4/0A b&c", state: STATE });
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
  });

  it("also brings a cancelled sign-in back", () => {
    const response = returned(GMAIL, { error: "access_denied", state: STATE }, cookieFrom(open()));
    expect(backToApp(response)).toContain("error%3Daccess_denied");
  });

  it("covers every sign-in that returns to One", () => {
    for (const back of [GMAIL, DRIVE, "/one/profile/google/oauth/return", "/one/setup/cloud/azure/return"]) {
      const response = returned(back, { code: "c", state: STATE }, cookieFrom(open({ back })));
      expect(backToApp(response)).toContain("http://127.0.0.1:49152/return");
    }
  });

  it("reassures a person who comes back from Stripe, then returns to the app", async () => {
    const back = { paymentRequestId: "11111111-1111-4111-8111-111111111111" };
    const cookie = cookieFrom(open({ back: "/one/feed", match: new URLSearchParams(back).toString() }));
    const response = returned("/one/feed", { ...back, checkout: "success" }, cookie);
    expect(response.status).toBe(200);
    const target = response.headers.get("refresh")!.replace("2;url=", "");
    expect(new URL(target).origin).toBe("http://127.0.0.1:49152");
    expect(new URL(target).searchParams.get("to")).toBe(`/one/feed?paymentRequestId=${back.paymentRequestId}&checkout=success`);
    const page = await response.text();
    expect(page).toContain("open the One app. One checks the result for you.");
    expect(page).not.toContain(KEY);
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(returned("/one/feed", {}, cookie).headers.get("refresh")).toBeNull();
  });

  it.each([
    "/one/feed", "/one/profile/account", "/one/profile/payouts", "/one/identity-verification",
    "/one/marketplace", "/one/finance/portfolio/analysis", "/ria/clients",
  ])("accepts %s, where the server sends people after Stripe", (back) => {
    expect(open({ back, match: "id=1" }).status).toBe(303);
  });

  it("says to connect again when the app was quit, without showing the sign-in code", async () => {
    const page = await returned(GMAIL, { code: "secret-code", state: STATE }, cookieFrom(open())).text();
    expect(page).toContain("open the One app. Then connect again.");
    expect(page).not.toContain("secret-code");
  });

  it("leaves every other return in the browser", () => {
    const cookie = cookieFrom(open());
    for (const response of [
      returned(GMAIL, { code: "c", state: STATE }),
      returned(GMAIL, { code: "c", state: "another" }, cookie),
      returned(GMAIL, { code: "c" }, cookie),
      returned("/one", { state: STATE }, cookie),
      proxy(new NextRequest(`${ORIGIN}${GMAIL}?state=${encodeURIComponent(STATE)}&state=x`, { headers: { cookie } })),
    ]) {
      expect(response.status).toBe(200);
      expect(response.headers.get("location")).toBeNull();
    }
  });

  it("keeps two connections apart", () => {
    const drive = cookieFrom(open({ back: DRIVE, match: "state=drive", port: "50000", key: "d".repeat(43) }));
    const response = returned(DRIVE, { state: "drive", code: "c" }, `${cookieFrom(open())}; ${drive}`);
    expect(backToApp(response)).toContain("http://127.0.0.1:50000/return");
  });

  it.each([
    ["a page outside the list", { back: "/one/vault" }, {}],
    ["another site", { back: "https://evil.example/return" }, {}],
    ["no match", { match: "" }, {}],
    ["a sign-in without its state", { match: "scope=mail" }, {}],
    ["a sign-in with an empty state", { match: "state=&scope=mail" }, {}],
    ["a host in the port", { port: "80@evil.example" }, {}],
    ["a system port", { port: "22" }, {}],
    ["a short key", { key: "short" }, {}],
    ["an endless wait", { minutes: "600" }, {}],
    ["a website as the sender", {}, { "sec-fetch-site": "cross-site" }],
    ["One's own page as the sender", {}, { "sec-fetch-site": "same-origin" }],
  ])("refuses %s", (_name, params, headers) => {
    const response = open(params as Record<string, string>, headers as Record<string, string>);
    expect(response.status).toBe(400);
    expect(response.headers.get("set-cookie")).toBeNull();
  });
});
