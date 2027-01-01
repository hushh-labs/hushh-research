import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { isOwnerPodRoute } from "@/lib/services/pod-app-access";

const INGRESS = resolve(process.cwd(), "../consent-protocol/api/middlewares/pod_ingress.py");

describe("Chat routes the app may send to the agent", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("lets the app send every fixed chat request the agent admits", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "development");
    const routes = [...readFileSync(INGRESS, "utf8").matchAll(/"\/api\/one\/pod\/(agent-chat[a-z/-]*)"/g)]
      .map((match) => match[1] ?? "");
    expect(routes).toContain("agent-chat/events");
    expect(routes.filter((route) => !isOwnerPodRoute(route))).toEqual([]);
  });

  it.each(["queue", "stop", "stream"])("lets a device send runs/<chat>/%s", (action) => {
    expect(isOwnerPodRoute(`agent-chat/runs/0b9f8c1e-1111-4222-8333-444455556666/${action}`)).toBe(true);
  });
});
