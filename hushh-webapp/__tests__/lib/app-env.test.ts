import { afterEach, describe, expect, it, vi } from "vitest";
import { browserTitlePrefix, resolveAppEnvironment } from "@/lib/app-env";
import { isObservabilityDebugEnabled } from "@/lib/observability/env";

describe("resolveAppEnvironment", () => {
  const ORIGINAL_ENV = process.env;

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.resetModules();
  });

  it("uses NEXT_PUBLIC_APP_ENV when provided", () => {
    process.env.NEXT_PUBLIC_APP_ENV = "development";

    expect(resolveAppEnvironment()).toBe("development");
  });

  it("maps dev to development", () => {
    process.env.NEXT_PUBLIC_APP_ENV = "dev";

    expect(resolveAppEnvironment()).toBe("development");
  });

  it("maps staging to uat", () => {
    process.env.NEXT_PUBLIC_APP_ENV = "staging";

    expect(resolveAppEnvironment()).toBe("uat");
  });

  it("falls back to observability env", () => {
    delete process.env.NEXT_PUBLIC_APP_ENV;
    process.env.NEXT_PUBLIC_OBSERVABILITY_ENV = "uat";

    expect(resolveAppEnvironment()).toBe("uat");
  });

  it("falls back to legacy environment mode", () => {
    delete process.env.NEXT_PUBLIC_APP_ENV;
    delete process.env.NEXT_PUBLIC_OBSERVABILITY_ENV;

    process.env.NEXT_PUBLIC_ENVIRONMENT_MODE = "production";

    expect(resolveAppEnvironment()).toBe("production");
  });

  it("defaults to production when NODE_ENV is production", () => {
    delete process.env.NEXT_PUBLIC_APP_ENV;
    delete process.env.NEXT_PUBLIC_OBSERVABILITY_ENV;
    delete process.env.NEXT_PUBLIC_ENVIRONMENT_MODE;

    process.env.NODE_ENV = "production";

    expect(resolveAppEnvironment()).toBe("production");
  });

  it("defaults to development when NODE_ENV is not production", () => {
    delete process.env.NEXT_PUBLIC_APP_ENV;
    delete process.env.NEXT_PUBLIC_OBSERVABILITY_ENV;
    delete process.env.NEXT_PUBLIC_ENVIRONMENT_MODE;

    process.env.NODE_ENV = "development";

    expect(resolveAppEnvironment()).toBe("development");
  });
});

describe("browser tab environment", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("uses the profile for display even when legacy telemetry says production", () => {
    vi.stubEnv("APP_RUNTIME_PROFILE", "uat");
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "");
    vi.stubEnv("NEXT_PUBLIC_OBSERVABILITY_ENV", "production");
    expect(browserTitlePrefix()).toBe("[UAT]");
    expect(resolveAppEnvironment()).toBe("production");
  });

  it.each([
    ["development", "", "", "[LOCAL]", "development"],
    ["production", "", "", "[LOCAL]", "production"],
    ["production", "", "dev", "[DEV]", "development"],
    ["production", "dev", "uat", "[DEV]", "uat"],
    ["production", "dev", "production", "", "production"],
  ] as const)("keeps runtime gates independent for %s profile %j app %j", (node, profile, app, prefix, runtime) => {
    vi.stubEnv("NODE_ENV", node);
    vi.stubEnv("APP_RUNTIME_PROFILE", profile);
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", app);
    vi.stubEnv("NEXT_PUBLIC_OBSERVABILITY_ENV", "");
    vi.stubEnv("NEXT_PUBLIC_ENVIRONMENT_MODE", "");
    expect(browserTitlePrefix()).toBe(prefix);
    expect(resolveAppEnvironment()).toBe(runtime);
  });
});

describe("verbose observability", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ["uat", "staging", true],
    ["development", "", true],
    ["production", "production", false],
    ["uat", "production", false],
    ["unknown", "uat", false],
    ["", "uat", false],
  ])("requires a recognised build declaration (%s, %s)", (app, telemetry, enabled) => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", app);
    vi.stubEnv("NEXT_PUBLIC_OBSERVABILITY_ENV", telemetry);
    vi.stubEnv("NEXT_PUBLIC_ENVIRONMENT_MODE", "");
    vi.stubEnv("NEXT_PUBLIC_OBSERVABILITY_DEBUG", "true");
    expect(isObservabilityDebugEnabled()).toBe(enabled);
  });
});
