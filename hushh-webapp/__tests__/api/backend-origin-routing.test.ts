import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  getDeveloperApiUrl,
  getPythonApiUrl,
  isDarkStageHost,
} from "@/app/api/_utils/backend";
import { resolveRuntimeBackendUrl } from "@/lib/runtime/settings";

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

describe("host-aware dark-stage backend origin routing", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("recognizes only exact dark-stage production hosts and stage Cloud Run tags", () => {
    expect(isDarkStageHost("stage.one.hussh.ai")).toBe(true);
    expect(isDarkStageHost("stage.one.hussh.si")).toBe(true);
    expect(isDarkStageHost("stage.one.hushh.ai")).toBe(true);
    expect(isDarkStageHost("stage.one.hushh.si")).toBe(true);
    expect(isDarkStageHost("stage---hushh-webapp-rpphvsc3tq-uc.a.run.app")).toBe(true);
    expect(isDarkStageHost("stage.one.hussh.ai:443")).toBe(true);

    expect(isDarkStageHost("one.hussh.si")).toBe(false);
    expect(isDarkStageHost("one.hussh.ai")).toBe(false);
    expect(isDarkStageHost("one.hushh.ai")).toBe(false);
    expect(isDarkStageHost("uat.one.hussh.ai")).toBe(false);
    expect(isDarkStageHost("stage.evil.example.com")).toBe(false);
    expect(isDarkStageHost("stage.one.hussh.ai.evil.com")).toBe(false);
    expect(isDarkStageHost("stage---other-service-abc.a.run.app")).toBe(false);
  });

  it("routes dark-stage requests to STAGE_BACKEND_URL without mutating live production traffic", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "production");
    vi.stubEnv("K_SERVICE", "hushh-webapp");
    vi.stubEnv("BACKEND_URL", "https://consent-protocol-live.a.run.app");
    vi.stubEnv("DEVELOPER_API_URL", "https://consent-protocol-live.a.run.app");
    vi.stubEnv("STAGE_BACKEND_URL", "https://stage---consent-protocol-rpphvsc3tq-uc.a.run.app");

    const stageReq = new Request("https://stage.one.hussh.ai/api/one/agent-chat", {
      headers: { host: "stage.one.hussh.ai" },
    });
    expect(getPythonApiUrl(stageReq)).toBe(
      "https://stage---consent-protocol-rpphvsc3tq-uc.a.run.app",
    );
    expect(getDeveloperApiUrl(stageReq)).toBe(
      "https://stage---consent-protocol-rpphvsc3tq-uc.a.run.app",
    );

    const liveReq = new Request("https://one.hussh.si/api/one/agent-chat", {
      headers: { host: "one.hussh.si" },
    });
    expect(getPythonApiUrl(liveReq)).toBe("https://consent-protocol-live.a.run.app");
    expect(getDeveloperApiUrl(liveReq)).toBe("https://consent-protocol-live.a.run.app");
  });

  it("falls back safely to https://stage.api.hussh.ai when STAGE_BACKEND_URL is unset", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "production");
    vi.stubEnv("K_SERVICE", "hushh-webapp");
    vi.stubEnv("BACKEND_URL", "https://consent-protocol-live.a.run.app");
    vi.stubEnv("STAGE_BACKEND_URL", "");
    vi.stubEnv("STAGE_PYTHON_API_URL", "");

    const stageReq = new Request("https://stage.one.hussh.si/api/one/agent-chat", {
      headers: { host: "stage.one.hussh.si" },
    });
    expect(getPythonApiUrl(stageReq)).toBe("https://stage.api.hussh.ai");
  });

  it("rejects x-forwarded-host spoofing when Host is a live production domain", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "production");
    vi.stubEnv("K_SERVICE", "hushh-webapp");
    vi.stubEnv("BACKEND_URL", "https://consent-protocol-live.a.run.app");
    vi.stubEnv("STAGE_BACKEND_URL", "https://stage---consent-protocol-rpphvsc3tq-uc.a.run.app");

    const spoofedReq = {
      headers: new Headers({
        host: "one.hussh.si",
        "x-forwarded-host": "stage.one.hussh.ai",
      }),
      url: "https://one.hussh.si/api/one/agent-chat",
    };
    expect(getPythonApiUrl(spoofedReq)).toBe("https://consent-protocol-live.a.run.app");
  });

  it("never enables dark-stage overrides in UAT or local development", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "uat");
    vi.stubEnv("K_SERVICE", "hushh-webapp");
    vi.stubEnv("BACKEND_URL", "https://api.uat.hushh.ai");
    vi.stubEnv("STAGE_BACKEND_URL", "https://stage.api.hussh.ai");

    const req = new Request("https://stage.one.hussh.ai/api/one/agent-chat", {
      headers: { host: "stage.one.hussh.ai" },
    });
    expect(getPythonApiUrl(req)).toBe("https://api.uat.hushh.ai");
  });

  it("routes browser direct backend streaming on dark-stage hosts to https://stage.api.hussh.ai", () => {
    vi.stubEnv("NEXT_PUBLIC_BACKEND_URL", "https://consent-protocol-live.run.app");
    vi.stubEnv("BACKEND_URL", "");
    vi.stubGlobal("window", { location: { hostname: "stage.one.hussh.ai" } });
    expect(resolveRuntimeBackendUrl()).toBe("https://stage.api.hussh.ai");

    vi.stubGlobal("window", { location: { hostname: "one.hussh.si" } });
    expect(resolveRuntimeBackendUrl()).toBe("https://consent-protocol-live.run.app");
  });

  it("enforces every Next.js API route passes request context to backend origin helpers", () => {
    const apiRoot = path.resolve(process.cwd(), "app/api");
    const offenders: string[] = [];
    for (const file of walkTsFiles(apiRoot)) {
      if (path.basename(file) === "backend.ts") continue;
      const content = fs.readFileSync(file, "utf8");
      if (/\b(?:getPythonApiUrl|getDeveloperApiUrl)\(\s*\)/.test(content)) {
        offenders.push(path.relative(apiRoot, file));
      }
      if (/process\.env\.NEXT_PUBLIC_BACKEND_URL/.test(content)) {
        offenders.push(`direct-env:${path.relative(apiRoot, file)}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
