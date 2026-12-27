// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatTasksAvailable } from "../chat-tasks-availability";

const platform = vi.hoisted(() => vi.fn(() => "web"));
vi.mock("@capacitor/core", () => ({
  Capacitor: { getPlatform: platform, isNativePlatform: () => platform() !== "web" },
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  platform.mockReturnValue("web");
});

describe("Chat task release boundaries", () => {
  it.each([
    ["dev", "https://dev.one.hussh.ai", true],
    ["development", "http://localhost:3000", true],
    ["dev", "https://one.hussh.ai", false],
    ["invalid", "https://one.hussh.ai", false],
    ["uat", "https://uat.one.hussh.ai", true],
    ["uat", "https://uat.one.hushh.ai", true],
    ["uat", "https://uat.one.hussh.si", true],
    ["uat", "https://one.hussh.ai", false],
    ["production", "https://stage.one.hussh.ai", true],
    ["production", "https://stage.one.hussh.si", true],
    ["production", "https://one.hussh.ai", false],
    ["production", "https://uat.one.hussh.ai", false],
    ["production", "https://stage.one.hussh.ai.invalid", false],
    ["production", "http://stage.one.hussh.ai", false],
    ["production", "https://stage.one.hussh.ai:8080", false],
  ] as const)("scopes the %s image on %s", (environment, origin, enabled) => {
    vi.stubGlobal("window", { location: new URL(origin) });
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", environment);
    vi.stubEnv("NEXT_PUBLIC_ONE_CHAT_TASKS_ENABLED", undefined);
    expect(chatTasksAvailable()).toBe(false);
    vi.stubEnv("NEXT_PUBLIC_ONE_CHAT_TASKS_ENABLED", "1");
    expect(chatTasksAvailable()).toBe(enabled);
    vi.stubEnv("NEXT_PUBLIC_ONE_CHAT_TASKS_ENABLED", "0");
    expect(chatTasksAvailable()).toBe(false);
  });

  it("keeps a fallback production environment off on the dark origin", () => {
    vi.stubGlobal("window", { location: new URL("https://stage.one.hussh.ai") });
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", undefined);
    vi.stubEnv("NEXT_PUBLIC_OBSERVABILITY_ENV", "production");
    vi.stubEnv("NEXT_PUBLIC_ONE_CHAT_TASKS_ENABLED", "1");
    expect(chatTasksAvailable()).toBe(false);
  });

  it.each((["ios", "android"] as const).flatMap(device => ([
    ["uat", "https://api.uat.hushh.ai", true],
    ["uat", "https://consent-protocol-f2gsa4kfsq-uc.a.run.app", true],
    ["uat", "https://api.hussh.ai", false],
    ["production", "https://stage.api.hussh.ai", true],
    ["production", "https://api.hussh.ai", false],
    ["production", "https://stage.api.hussh.ai.invalid", false],
  ] as const).map(row => [device, ...row] as const)))("requires matching %s packaging for %s on %s", (device, environment, backend, enabled) => {
    vi.stubGlobal("window", { location: new URL(device === "ios" ? "capacitor://localhost" : "https://localhost") });
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", environment);
    vi.stubEnv("BACKEND_URL", undefined);
    vi.stubEnv("NEXT_PUBLIC_BACKEND_URL", backend);
    platform.mockReturnValue(device);
    vi.stubEnv("NEXT_PUBLIC_ONE_CHAT_TASKS_ENABLED", undefined);
    expect(chatTasksAvailable()).toBe(false);
    vi.stubEnv("NEXT_PUBLIC_ONE_CHAT_TASKS_ENABLED", "1");
    expect(chatTasksAvailable()).toBe(enabled);
    vi.stubEnv("NEXT_PUBLIC_ONE_CHAT_TASKS_ENABLED", "0");
    expect(chatTasksAvailable()).toBe(false);
  });
});
