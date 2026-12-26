import { describe, expect, it } from "vitest";

import { buildIosUatRuntimeEnv } from "../../scripts/native/prepare-ios-uat-archive.mjs";

describe("iOS UAT native runtime env", () => {
  it("keeps UAT enrollment scoped to UAT despite production shell and file defaults", () => {
    const env = buildIosUatRuntimeEnv({
      processEnv: { NEXT_PUBLIC_PASSKEY_RP_ID: "one.hushh.ai" },
      uatValues: { NEXT_PUBLIC_PASSKEY_RP_ID: "one.hushh.ai" },
      localValues: {},
    });
    expect(env.NEXT_PUBLIC_PASSKEY_RP_ID).toBe("uat.one.hushh.ai");
  });

  it("falls back from placeholder UAT env to the canonical UAT backend and shared local Firebase config", () => {
    const env = buildIosUatRuntimeEnv({
      processEnv: {},
      uatValues: {
        NEXT_PUBLIC_BACKEND_URL: "https://consent-protocol-<uat-hash>-uc.a.run.app",
        NEXT_PUBLIC_FIREBASE_API_KEY: "replace_with_shared_firebase_api_key",
      },
      localValues: {
        NEXT_PUBLIC_BACKEND_URL: "http://localhost:8000",
        NEXT_PUBLIC_FIREBASE_API_KEY: "local-firebase-api-key",
        NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: "hushh-pda.firebaseapp.com",
        NEXT_PUBLIC_FIREBASE_PROJECT_ID: "hushh-pda",
        NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: "hushh-pda.firebasestorage.app",
        NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID: "1006304528804",
        NEXT_PUBLIC_FIREBASE_APP_ID: "1:1006304528804:web:test",
      },
    });

    expect(env.APP_RUNTIME_PROFILE).toBe("uat");
    expect(env.NEXT_PUBLIC_APP_ENV).toBe("uat");
    expect(env.NEXT_PUBLIC_APP_URL).toBe("https://uat.one.hussh.ai");
    expect(env.NEXT_PUBLIC_PASSKEY_RP_ID).toBe("uat.one.hushh.ai");
    expect(env.NEXT_DIST_DIR).toBe(".next-native-uat");
    expect(env.NEXT_PUBLIC_BACKEND_URL).toBe(
      "https://consent-protocol-f2gsa4kfsq-uc.a.run.app",
    );
    expect(env.NEXT_PUBLIC_DRIVE_NATIVE_CALLBACK_ORIGIN).toBe("https://api.uat.hushh.ai");
    expect(env.NEXT_PUBLIC_FIREBASE_API_KEY).toBe("local-firebase-api-key");
    expect(env.NEXT_PUBLIC_FIREBASE_PROJECT_ID).toBe("hushh-pda");
  });

  it("lets an explicit non-local shell backend override the default UAT backend", () => {
    const env = buildIosUatRuntimeEnv({
      processEnv: {
        NEXT_PUBLIC_BACKEND_URL: "https://consent-protocol-preview.example.run.app/",
        NEXT_PUBLIC_DRIVE_NATIVE_CALLBACK_ORIGIN: "https://unregistered.example",
      },
      uatValues: {},
      localValues: {},
    });

    expect(env.NEXT_PUBLIC_BACKEND_URL).toBe(
      "https://consent-protocol-preview.example.run.app",
    );
    expect(env.NEXT_PUBLIC_DRIVE_NATIVE_CALLBACK_ORIGIN).toBe("https://api.uat.hushh.ai");
  });
});

describe("Connector switches in iOS archives", () => {
  it.each([
    ["false", "true", "true"],
    ["true", "false", "true"],
    ["true", "true", "false"],
  ])("preserves mail=%s and calendar=%s and location=%s", async (mail, calendar, location) => {
    const { buildIosProdRuntimeEnv } = await import("../../scripts/native/prepare-ios-prod-archive.mjs");
    const switches = {
      NEXT_PUBLIC_ONE_MAIL_ENABLED: mail,
      NEXT_PUBLIC_ONE_CALENDAR_ENABLED: calendar,
      NEXT_PUBLIC_ONE_MAIN_CHAT_LOCATION_ENABLED: location,
    };
    const prod = { ...switches, NEXT_PUBLIC_BACKEND_URL: "https://api.hussh.ai" };
    expect(buildIosProdRuntimeEnv(prod, "production")).toMatchObject(switches);
    expect(buildIosUatRuntimeEnv({
      processEnv: switches,
      uatValues: { NEXT_PUBLIC_ONE_MAIL_ENABLED: calendar, NEXT_PUBLIC_ONE_CALENDAR_ENABLED: mail },
      localValues: {},
    })).toMatchObject(switches);
  });
});

describe("Chat task archive target isolation", () => {
  const stale = { NEXT_PUBLIC_ONE_CHAT_TASKS_ENABLED: "1" };

  it("requires explicit UAT inputs and ignores a stale overlay", () => {
    const uat = {
      APP_RUNTIME_PROFILE: "uat",
      NEXT_PUBLIC_APP_ENV: "uat",
      NEXT_PUBLIC_BACKEND_URL: "https://api.uat.hushh.ai",
    };
    const flag = (processEnv: Record<string, string>) =>
      buildIosUatRuntimeEnv({ processEnv, uatValues: stale, localValues: stale }).NEXT_PUBLIC_ONE_CHAT_TASKS_ENABLED;
    expect(flag(uat)).toBe("1");
    expect(flag({})).toBe("0");
    expect(flag({ ...uat, NEXT_PUBLIC_BACKEND_URL: "https://api.hussh.ai" })).toBe("0");
    expect(flag({ ...uat, NEXT_PUBLIC_BACKEND_URL: "" })).toBe("0");
  });

  it("overwrites a previous dark flag when packaging live or fallback archives", async () => {
    const { buildIosProdRuntimeEnv } = await import("../../scripts/native/prepare-ios-prod-archive.mjs");
    const dark = {
      ...stale,
      NEXT_PUBLIC_APP_ENV: "production",
      NEXT_PUBLIC_BACKEND_URL: "https://stage.api.hussh.ai",
      NEXT_PUBLIC_APP_URL: "https://stage.one.hussh.ai",
    };
    const live = { ...dark, NEXT_PUBLIC_BACKEND_URL: "https://api.hussh.ai", NEXT_PUBLIC_APP_URL: "https://one.hussh.ai" };
    expect(buildIosProdRuntimeEnv(dark, "stage_dark").NEXT_PUBLIC_ONE_CHAT_TASKS_ENABLED).toBe("1");
    expect(buildIosProdRuntimeEnv(live, "stage_dark").NEXT_PUBLIC_ONE_CHAT_TASKS_ENABLED).toBe("0");
    expect(buildIosProdRuntimeEnv(dark, "production").NEXT_PUBLIC_ONE_CHAT_TASKS_ENABLED).toBe("0");
    expect(buildIosProdRuntimeEnv(live, "production").NEXT_PUBLIC_ONE_CHAT_TASKS_ENABLED).toBe("0");
    expect(buildIosProdRuntimeEnv(dark, undefined).NEXT_PUBLIC_ONE_CHAT_TASKS_ENABLED).toBe("0");
  });
});
