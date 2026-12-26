import { NextRequest } from "next/server";
import { expect, it } from "vitest";
import { proxy } from "../../proxy";
import { buildOneChatEntry } from "@/lib/navigation/routes";

const location = (path: string) => proxy(new NextRequest("https://localhost" + path)).headers.get("location");
it.each(["", "/", "/index.html", "?redirect=/one/setup"])("redirects stale setup%s exactly once", (suffix) => {
  expect(location("/one/setup" + suffix)).toBe("https://localhost/");
  expect(location("/")).toBeNull();
});
it.each(["cloud", "cloud/azure/return", "connections", "connected-systems", "gmail", "calendar",
  "email", "location", "finance", "finance/import", "kai", "ria", "example"])("keeps %s reachable", (child) => {
  const path = "/one/setup/" + child;
  const redirected = location(path + "?code=test&state=nonce");
  if (redirected) {
    const url = new URL(redirected);
    expect(url.pathname).not.toBe("/");
    expect(url.searchParams.get("code")).toBe("test");
    expect(url.searchParams.get("state")).toBe("nonce");
  }
  expect(new URL(buildOneChatEntry(path), "https://localhost").searchParams.get("return_to")).toBe(path);
});
it.each(["/", "//elsewhere", "/\\example", "javascript:alert(1)", "/one/setup", "/one/setup/index.html", "/login", "/register-phone"])("rejects unsafe or recursive %s", (path) => {
  expect(buildOneChatEntry(path)).toBe("/");
});
