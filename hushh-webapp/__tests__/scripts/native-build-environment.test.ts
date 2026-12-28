// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { verifyPrebuiltNativeEnvironment, isSharedDevSimulatorBuild, nativeProfileMetadata, resolveNativeBuildEnvironment } from "../../scripts/native/native-build-environment.mjs";
import { resolveAndroidNativeEnv } from "../../scripts/native/with-android-native-env.mjs";

const directories: string[] = [];
it("enables the shared Dev simulator features only for the ordinary app on the pinned backend", () => {
  const build = { APP_RUNTIME_PROFILE: "dev", NEXT_PUBLIC_BACKEND_URL: "https://consent-protocol-621416509462.us-central1.run.app" };
  expect(isSharedDevSimulatorBuild(build)).toBe(true);
  for (const override of [
    { APP_RUNTIME_PROFILE: "uat" }, { APP_RUNTIME_PROFILE: "prod" },
    { NEXT_PUBLIC_BACKEND_URL: "https://sandbox.example" },
    { NEXT_PUBLIC_BACKEND_URL: build.NEXT_PUBLIC_BACKEND_URL + "/other" },
    { NEXT_PUBLIC_SCOPE_COMMERCE_SANDBOX_ORIGIN: "https://sandbox.example" },
    { NEXT_PUBLIC_IOS_BUNDLE_ID: "com.hushh.app.scopecommerce.sandbox" },
  ]) expect(isSharedDevSimulatorBuild({ ...build, ...override })).toBe(false);
});

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "native-profile-fixture-"));
  directories.push(directory);
  return directory;
}
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
const dev = {
  APP_RUNTIME_PROFILE: "dev",
  NEXT_PUBLIC_APP_ENV: "uat",
  NEXT_PUBLIC_BACKEND_URL: "https://dev-backend.example",
  NEXT_PUBLIC_APP_URL: "https://dev-app.example",
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: "dev-fixture",
  NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: "dev-fixture.firebaseapp.com",
  NEXT_PUBLIC_FIREBASE_API_KEY: "synthetic-public-key",
  NEXT_PUBLIC_FIREBASE_APP_ID: "synthetic-web-app",
  NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID: "123456",
};
function writeProfile(directory: string, name: string, values: Record<string, string>) {
  writeFileSync(join(directory, name), Object.entries(values).map(([key, value]) => `${key}=${value}`).join("\n"));
}

describe("native build profile authority", () => {
  it("uses canonical profile aliases and dev's UAT runtime semantics", () => {
    expect(nativeProfileMetadata("dev-remote")).toEqual({ profile: "dev", source: ".env.dev.local", environment: "uat" });
    expect(() => nativeProfileMetadata("invalid-profile")).toThrow("Unsupported native build runtime profile");
  });

  it("selects dev without importing the saved UAT overlay or modifying files", () => {
    const appRoot = fixture();
    writeProfile(appRoot, ".env.dev.local", dev);
    writeProfile(appRoot, ".env.native.ios.local", { APP_RUNTIME_PROFILE: "uat", NEXT_PUBLIC_BACKEND_URL: "https://uat.example", NEXT_PUBLIC_UNRELATED_UAT_VALUE: "must-not-inherit" });
    const before = readFileSync(join(appRoot, ".env.dev.local"), "utf8");
    const resolved = resolveNativeBuildEnvironment({ appRoot, env: { APP_RUNTIME_PROFILE: "dev", NEXT_DIST_DIR: "/tmp/isolated-build", NODE_OPTIONS: "--max-old-space-size=4096" }, audit: true });
    expect(resolved.NEXT_PUBLIC_BACKEND_URL).toBe(dev.NEXT_PUBLIC_BACKEND_URL);
    expect(resolved.NEXT_PUBLIC_APP_ENV).toBe("uat");
    expect(resolved.NEXT_PUBLIC_UNRELATED_UAT_VALUE).toBeUndefined();
    expect(resolved.NEXT_PUBLIC_GOOGLE_MAPS_ANDROID_API_KEY).toBe("");
    expect(resolved.NEXT_DIST_DIR).toBe("/tmp/isolated-build");
    expect(resolved.NODE_OPTIONS).toBe("--max-old-space-size=4096");
    expect(readFileSync(join(appRoot, ".env.dev.local"), "utf8")).toBe(before);
    expect(resolveNativeBuildEnvironment({ appRoot, env: { APP_RUNTIME_PROFILE: "dev" } }).NEXT_PUBLIC_BACKEND_URL).toBe(dev.NEXT_PUBLIC_BACKEND_URL);
  });

  it("refuses missing dev identity instead of borrowing UAT", () => {
    const appRoot = fixture();
    writeProfile(appRoot, ".env.uat.local", { ...dev, APP_RUNTIME_PROFILE: "uat" });
    writeProfile(appRoot, ".env.native.ios.local", { ...dev, APP_RUNTIME_PROFILE: "uat" });
    writeProfile(appRoot, ".env.local", { ...dev, APP_RUNTIME_PROFILE: "uat" });
    expect(() => resolveNativeBuildEnvironment({ appRoot, env: { APP_RUNTIME_PROFILE: "dev" }, audit: true })).toThrow("incomplete");
    expect(() => resolveNativeBuildEnvironment({ appRoot, env: { APP_RUNTIME_PROFILE: "dev" } })).toThrow("incomplete");
  });

  it("preserves UAT audit defaults and the unselected release overlay", () => {
    const appRoot = fixture();
    writeProfile(appRoot, ".env.uat.local", { ...dev, APP_RUNTIME_PROFILE: "uat" });
    writeProfile(appRoot, ".env.native.ios.local", { NEXT_PUBLIC_BACKEND_URL: "https://saved-release.example" });
    expect(resolveNativeBuildEnvironment({ appRoot, env: {}, audit: true }).APP_RUNTIME_PROFILE).toBe("uat");
    expect(resolveNativeBuildEnvironment({ appRoot, env: {} }).NEXT_PUBLIC_BACKEND_URL).toBe("https://saved-release.example");
  });

  it("preserves explicit process values and refuses conflicting runtime semantics", () => {
    const appRoot = fixture();
    writeProfile(appRoot, ".env.dev.local", dev);
    expect(resolveNativeBuildEnvironment({ appRoot, env: { APP_RUNTIME_PROFILE: "dev", NEXT_PUBLIC_BACKEND_URL: "https://explicit-dev.example" }, audit: true }).NEXT_PUBLIC_BACKEND_URL).toBe("https://explicit-dev.example");
    expect(() => resolveNativeBuildEnvironment({ appRoot, env: { APP_RUNTIME_PROFILE: "dev", NEXT_PUBLIC_APP_ENV: "production" }, audit: true })).toThrow("conflicts");
  });

  it.each(["http://127.0.0.1:8000", "https://user:synthetic-secret@host.example", "https://host.example?token=synthetic-secret"])("refuses unsafe audit origins without disclosing them", (backend) => {
    const appRoot = fixture();
    writeProfile(appRoot, ".env.dev.local", dev);
    expect(() => resolveNativeBuildEnvironment({ appRoot, env: { APP_RUNTIME_PROFILE: "dev", NEXT_PUBLIC_BACKEND_URL: backend }, audit: true })).toThrow("remote HTTPS backend without embedded credentials");
  });

  it("fails closed when a stale iOS native overlay disagrees with .env.local Firebase project", () => {
    const appRoot = fixture();
    writeProfile(appRoot, ".env.local", {
      APP_RUNTIME_PROFILE: "local",
      NEXT_PUBLIC_BACKEND_URL: "http://localhost:8000",
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: "hushh-pda-dev",
    });
    writeProfile(appRoot, ".env.native.ios.local", {
      APP_RUNTIME_PROFILE: "uat",
      NEXT_PUBLIC_BACKEND_URL: "https://uat.example",
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: "hushh-pda",
    });
    expect(() => resolveNativeBuildEnvironment({ appRoot, env: {} })).toThrow(/Stale \.env\.native\.ios\.local.*hushh-pda.*hushh-pda-dev/);
  });

  it("loads .env.local when unprofiled and no saved native overlay exists", () => {
    const appRoot = fixture();
    writeProfile(appRoot, ".env.local", {
      APP_RUNTIME_PROFILE: "local",
      NEXT_PUBLIC_BACKEND_URL: "http://localhost:8000",
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: "hushh-pda-dev",
      NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID: "621416509462",
    });
    const resolved = resolveNativeBuildEnvironment({ appRoot, env: {} });
    expect(resolved.NEXT_PUBLIC_FIREBASE_PROJECT_ID).toBe("hushh-pda-dev");
    expect(resolved.NEXT_PUBLIC_BACKEND_URL).toBe("http://localhost:8000");
  });

  it("switches Android native profiles cleanly, forwards Google Web Client ID, and rejects stale overlay drift", () => {
    const appRoot = fixture();
    writeProfile(appRoot, ".env.dev.local", {
      ...dev,
      NEXT_PUBLIC_FIREBASE_GOOGLE_WEB_CLIENT_ID: "1006304528804-3dnrnqrga1nrv9p823bos2itrg5bra1c.apps.googleusercontent.com",
    });
    writeProfile(appRoot, ".env.local", {
      APP_RUNTIME_PROFILE: "local",
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: "hushh-pda-dev",
    });
    writeProfile(appRoot, ".env.native.ios.local", {
      APP_RUNTIME_PROFILE: "uat",
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: "hushh-pda",
    });
    expect(() => resolveAndroidNativeEnv({}, { appRoot })).toThrow(/Stale \.env\.native\.ios\.local/);

    const explicit = resolveAndroidNativeEnv({ APP_RUNTIME_PROFILE: "dev" }, { appRoot });
    expect(explicit.sourceFile).toBe(".env.dev.local");
    expect(explicit.env.NEXT_DIST_DIR).toBe(".next-native-android");
    expect(explicit.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID).toBe("dev-fixture");
    expect(explicit.env.NEXT_PUBLIC_FIREBASE_GOOGLE_WEB_CLIENT_ID).toBe(
      "1006304528804-3dnrnqrga1nrv9p823bos2itrg5bra1c.apps.googleusercontent.com",
    );
  });
});

describe("prebuilt native target validation", () => {
  function bundle(backend = dev.NEXT_PUBLIC_BACKEND_URL, project = dev.NEXT_PUBLIC_FIREBASE_PROJECT_ID) {
    const appPath = fixture();
    writeFileSync(join(appPath, "capacitor.config.json"), JSON.stringify({ plugins: { One: { backendUrl: backend } } }));
    writeFileSync(join(appPath, "GoogleService-Info.plist"), `<plist><dict><key>PROJECT_ID</key><string>${project}</string></dict></plist>`);
    return appPath;
  }
  it("accepts the selected bundled backend and shared Firebase identity", () => {
    expect(() => verifyPrebuiltNativeEnvironment({ appPath: bundle(), env: dev })).not.toThrow();
  });
  it("rejects a foreign bundled backend despite the selected host environment", () => {
    expect(() => verifyPrebuiltNativeEnvironment({ appPath: bundle("https://foreign.example"), env: dev })).toThrow("rebuild");
  });
  it("rejects a foreign Firebase project", () => {
    expect(() => verifyPrebuiltNativeEnvironment({ appPath: bundle(undefined, "foreign"), env: dev })).toThrow("rebuild");
  });
  it("rejects missing artifacts without exposing their contents", () => {
    expect(() => verifyPrebuiltNativeEnvironment({ appPath: fixture(), env: dev })).toThrow("rebuild");
  });
  it.skipIf(process.platform !== "darwin")("validates Xcode's binary plist instead of requiring source XML", () => {
    const appPath = bundle();
    writeFileSync(join(appPath, "GoogleService-Info.plist"), Buffer.from("YnBsaXN0MDDRAQJaUFJPSkVDVF9JRFtkZXYtZml4dHVyZQgLFgAAAAAAAAEBAAAAAAAAAAMAAAAAAAAAAAAAAAAAAAAi", "base64"));
    expect(() => verifyPrebuiltNativeEnvironment({ appPath, env: dev })).not.toThrow();
    expect(() => verifyPrebuiltNativeEnvironment({ appPath, env: { ...dev, NEXT_PUBLIC_FIREBASE_PROJECT_ID: "foreign" } })).toThrow("rebuild");
  });
  it.skipIf(process.platform !== "darwin")("refuses corrupted binary plists with sanitized errors", () => {
    const appPath = bundle();
    writeFileSync(join(appPath, "GoogleService-Info.plist"), "bplist00synthetic-invalid");
    expect(() => verifyPrebuiltNativeEnvironment({ appPath, env: dev })).toThrow("Prebuilt native identity cannot be verified");
  });
  it("uses bundle validation in the route skip-build branch", () => {
    const source = readFileSync(join(process.cwd(), "scripts/native/ios-route-audit.mjs"), "utf8");
    expect(source).not.toContain("resolveNativeTestBackendUrl");
    expect(source).toContain("verifyPrebuiltNativeEnvironment({ appPath, env: process.env })");
  });
});
