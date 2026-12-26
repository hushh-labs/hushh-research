import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { isOwnerPodRoute } from "@/lib/services/pod-app-access";

// The agent admits only these paths, and the app keeps its own copy of the list.
// A Files action missing from either copy passes its own tests and fails for people.
const INGRESS = resolve(process.cwd(), "../consent-protocol/api/middlewares/pod_ingress.py");
const QUEUE_ONLY = new Set(["files/worker"]);

function agentFilesRoutes(): string[] {
  const source = readFileSync(INGRESS, "utf8");
  return [...source.matchAll(/"\/api\/one\/pod\/(files\/[a-z/-]+)"/g)]
    .map((match) => match[1] ?? "")
    .filter((route) => !QUEUE_ONLY.has(route));
}

describe("Files routes the app may send to the agent", () => {
  it("lets the app send every owner Files request the agent admits", () => {
    const routes = agentFilesRoutes();
    expect(routes.length).toBeGreaterThan(20);
    expect(routes.filter((route) => !isOwnerPodRoute(route))).toEqual([]);
  });

  it.each(["recent", "search", "replace", "purge", "chat-staging/unpromote"])(
    "has files/%s on both lists",
    (name) => {
      expect(agentFilesRoutes()).toContain(`files/${name}`);
      expect(isOwnerPodRoute(`files/${name}`)).toBe(true);
    },
  );

  it("still refuses the queue worker and unknown Files paths", () => {
    expect(isOwnerPodRoute("files/worker")).toBe(false);
    expect(isOwnerPodRoute("files/purge/all")).toBe(false);
  });
});
