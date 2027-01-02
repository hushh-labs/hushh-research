import { execFileSync } from "node:child_process";
import {
  existsSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";
import { syncNativeFirebaseConfigs } from "../../scripts/native/sync-native-firebase-configs.mjs";
import { LOCAL_FIREBASE_PROJECTS, writeValidatedNativeFirebaseConfig } from "../../scripts/native/hydrate-local-firebase-configs.mjs";
import { validateNativeFirebaseIdentity } from "../../scripts/native/native-firebase-identity.mjs";
import { iosBackendPlugins, verifyPrebuiltNativeEnvironment } from "../../scripts/native/native-build-environment.mjs";

it("stages UAT Auth and Analytics without a production identity, then preserves production", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "hushh-ios-firebase-split-")));
  const appRoot = path.join(root, "hushh-webapp");
  const plist = (project: string, sender: string, appId: string) =>
    `<plist><dict><key>PROJECT_ID</key><string>${project}</string>` +
    `<key>GCM_SENDER_ID</key><string>${sender}</string><key>GOOGLE_APP_ID</key><string>${appId}</string>` +
    "<key>BUNDLE_ID</key><string>com.hushh.app</string><key>API_KEY</key><string>fixture</string>" +
    "<key>CLIENT_ID</key><string>fixture.apps.googleusercontent.com</string><key>REVERSED_CLIENT_ID</key><string>com.googleusercontent.apps.fixture</string></dict></plist>";
  const shared = plist("hushh-pda", "1006304528804", "1:1006304528804:ios:eb2720b5eda7da4bcfd931");
  const analytics = plist("hushh-pda-uat", "745506018753", "1:745506018753:ios:efea0fede200b1d1778b40");
  const localAnalytics = path.join(appRoot, ".env.local.d/ios/uat-analytics/GoogleService-Info.plist");
  const appPath = path.join(appRoot, "ios/App/App");
  const bundled = path.join(appPath, "GoogleService-Info.plist");
  const bundledIdentity = path.join(appPath, "FirebaseIdentity/GoogleService-Info.plist");
  const packageRoot = "node_modules/@capacitor-firebase";
  const auth = "authentication/ios/Plugin/FirebaseAuthentication.swift";
  const messaging = "messaging/ios/Plugin/FirebaseMessaging.swift";
  const sync = () => syncNativeFirebaseConfigs({ appRoot, monorepoRoot: root, platform: "ios" });
  try {
    vi.stubEnv("APP_RUNTIME_PROFILE", "uat");
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "uat");
    vi.stubEnv("NEXT_PUBLIC_FIREBASE_PROJECT_ID", "hushh-pda-uat");
    vi.stubEnv("NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID", "745506018753");
    mkdirSync(path.dirname(localAnalytics), { recursive: true });
    mkdirSync(appPath, { recursive: true });
    copyFileSync(path.join(process.cwd(), "ios/App/App/Info.plist"), path.join(appPath, "Info.plist"));
    writeFileSync(path.join(root, "GoogleService-Info.plist"), analytics);
    writeFileSync(localAnalytics, shared);
    expect(sync).toThrow(/invalid Firebase plist for hushh-pda-uat/);
    expect(existsSync(bundled)).toBe(false);
    writeFileSync(localAnalytics, analytics);
    writeFileSync(path.join(root, "GoogleService-Info.plist"), shared);
    expect(sync).toThrow(/Native\/web Firebase project mismatch/);
    writeFileSync(path.join(root, "GoogleService-Info.plist"), analytics);
    for (const file of [auth, messaging,
      "authentication/ios/Plugin/Handlers/PhoneAuthProviderHandler.swift",
      "authentication/ios/Plugin/Handlers/OAuthProviderHandler.swift",
      "authentication/ios/Plugin/Handlers/GoogleAuthProviderHandler.swift",
    ]) {
      const target = path.join(appRoot, packageRoot, file);
      mkdirSync(path.dirname(target), { recursive: true });
      copyFileSync(path.join(process.cwd(), packageRoot, file), target);
    }
    const fixtureMessaging = path.join(appRoot, packageRoot, messaging);
    const fixtureAuth = path.join(appRoot, packageRoot, auth);
    const originalMessaging = readFileSync(fixtureMessaging, "utf8");
    const originalAuth = readFileSync(fixtureAuth, "utf8");
    writeFileSync(fixtureMessaging, originalMessaging + "\n// unreviewed dependency change");
    expect(sync).toThrow(/Unexpected iOS Firebase bridge source/);
    expect(readFileSync(fixtureAuth, "utf8")).toBe(originalAuth);
    expect(existsSync(bundledIdentity)).toBe(false);
    writeFileSync(fixtureMessaging, originalMessaging);
    expect(sync().iosCopied).toBe(true);
    expect(sync().iosCopied).toBe(false);
    expect(readFileSync(bundled, "utf8")).toBe(analytics);
    expect(readFileSync(bundledIdentity, "utf8")).toBe(analytics);
    expect(readFileSync(fixtureAuth, "utf8")).toContain("Auth.auth(app: $0)");
    expect(readFileSync(fixtureMessaging, "utf8")).toContain("retrieveFCMToken(forSenderID: shared.options.gcmSenderID");
    const backend = "https://api.uat.hushh.ai";
    const plugins = Object.fromEntries(iosBackendPlugins.map(name => [name, { backendUrl: backend }]));
    writeFileSync(path.join(appPath, "capacitor.config.json"), JSON.stringify({ plugins }));
    const env = { APP_RUNTIME_PROFILE: "uat", NEXT_PUBLIC_BACKEND_URL: backend, NEXT_PUBLIC_FIREBASE_PROJECT_ID: "hushh-pda-uat" };
    expect(() => verifyPrebuiltNativeEnvironment({ appPath, env, appRoot })).not.toThrow();

    const staged = [bundled, bundledIdentity, path.join(appPath, "Info.plist")];
    const snapshot = () => staged.map((file) => readFileSync(file));
    const before = snapshot();
    vi.stubEnv("APP_RUNTIME_PROFILE", undefined);
    vi.stubEnv("NEXT_PUBLIC_FIREBASE_PROJECT_ID", undefined);
    vi.stubEnv("NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID", undefined);
    expect(sync).toThrow(/ios:prepare:uat/);
    expect(snapshot()).toEqual(before);

    vi.stubEnv("APP_RUNTIME_PROFILE", "prod");
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "production");
    vi.stubEnv("NEXT_PUBLIC_FIREBASE_PROJECT_ID", "hushh-pda");
    vi.stubEnv("NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID", "1006304528804");
    const source = path.join(root, "GoogleService-Info.plist");
    writeFileSync(source, shared.replace("com.googleusercontent.apps.fixture", "com.googleusercontent.apps.foreign"));
    expect(sync).toThrow(/inconsistent Google client/);
    expect(snapshot()).toEqual(before);

    writeFileSync(source, shared);
    sync();
    expect(readFileSync(bundled, "utf8")).toBe(shared);
    expect(existsSync(bundledIdentity)).toBe(false);
    expect(() => verifyPrebuiltNativeEnvironment({ appPath, env, appRoot })).toThrow(/rebuild the app/);
  } finally {
    vi.unstubAllEnvs();
    expect(root.startsWith(realpathSync(tmpdir()) + path.sep)).toBe(true);
    rmSync(root, { recursive: true, force: true });
  }
});

describe("native Firebase config sync CLI", () => {
  it("moves the iOS Google callback with the selected Firebase client and preserves other links", () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "native-google-client-")));
    const appRoot = path.join(root, "app");
    const info = path.join(appRoot, "ios/App/App/Info.plist");
    try {
      vi.stubEnv("NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID", "12345");
      mkdirSync(path.dirname(info), { recursive: true });
      writeFileSync(info, `<plist version="1.0"><dict><key>GIDClientID</key><string>old.apps.googleusercontent.com</string><key>CFBundleURLTypes</key><array><dict><key>CFBundleURLSchemes</key><array><string>com.googleusercontent.apps.old</string></array></dict><dict><key>CFBundleURLName</key><string>messages</string><key>CFBundleURLSchemes</key><array><string>hushh</string></array></dict></array><key>NSCameraUsageDescription</key><string>Keep this declaration.</string></dict></plist>`);
      const writeConfig = (client: string) => writeFileSync(path.join(root, "GoogleService-Info.plist"),
        `<plist version="1.0"><dict><key>BUNDLE_ID</key><string>com.hushh.app</string><key>PROJECT_ID</key><string>dev-fixture</string><key>GCM_SENDER_ID</key><string>12345</string><key>GOOGLE_APP_ID</key><string>1:12345:ios:fixture</string><key>CLIENT_ID</key><string>${client}.apps.googleusercontent.com</string><key>REVERSED_CLIENT_ID</key><string>com.googleusercontent.apps.${client}</string></dict></plist>`);
      const sync = () => syncNativeFirebaseConfigs({ appRoot, monorepoRoot: root, platform: "ios", expectedProjectId: "dev-fixture" });
      for (const client of ["dev-client", "production-client"]) {
        writeConfig(client);
        sync();
        const updated = readFileSync(info, "utf8");
        expect(updated).toContain(`<string>${client}.apps.googleusercontent.com</string>`);
        expect(updated).toContain(`<string>com.googleusercontent.apps.${client}</string>`);
        expect(updated).toContain("<string>hushh</string>");
        expect(updated).toContain("<string>Keep this declaration.</string>");
        const bytes = readFileSync(info);
        sync();
        expect(readFileSync(info)).toEqual(bytes);
      }
      const before = readFileSync(info);
      const sdk = path.join(appRoot, "ios/App/App/GoogleService-Info.plist");
      const priorSdk = readFileSync(sdk);
      writeConfig("mismatched-client");
      const source = path.join(root, "GoogleService-Info.plist");
      writeFileSync(source, readFileSync(source, "utf8").replace("com.googleusercontent.apps.mismatched-client", "com.googleusercontent.apps.foreign"));
      expect(sync).toThrow(/Google.*client|client.*Google/i);
      expect(readFileSync(info)).toEqual(before);
      expect(readFileSync(sdk)).toEqual(priorSdk);
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });
  it.each(["ios", "android"])("validates %s configs with the build overlay instead of the shell identity", (platform) => {
    const fixtureRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "hushh-native-overlay-")));
    // Every recursive cleanup target is this newly created, absolute temp fixture.
    const appRoot = path.join(fixtureRoot, "hushh-webapp");
    try {
      for (const relative of [
        `scripts/native/with-${platform}-native-env.mjs`,
        "scripts/native/native-runtime-contract.mjs",
        "scripts/native/native-build-environment.mjs",
        "scripts/native/native-firebase-identity.mjs",
        "scripts/native/ios-firebase-config.mjs",
        "scripts/native/ios-firebase-bridge.mjs",
        "scripts/native/sync-native-firebase-configs.mjs",
        "scripts/native/sync-ios-google-signin.py",
        "scripts/testing/reviewer-test-identity.mjs",
      ]) {
        const destination = path.join(appRoot, relative);
        mkdirSync(path.dirname(destination), { recursive: true });
        copyFileSync(path.join(process.cwd(), relative), destination);
      }
      writeFileSync(path.join(appRoot, "capacitor.config.ts"), "export {};\n");
      if (platform === "ios") {
        const info = path.join(appRoot, "ios/App/App/Info.plist");
        mkdirSync(path.dirname(info), { recursive: true });
        copyFileSync(path.join(process.cwd(), "ios/App/App/Info.plist"), info);
      }
      writeFileSync(path.join(appRoot, `.env.native.${platform}.local`),
        "APP_RUNTIME_PROFILE=dev\nNEXT_PUBLIC_FIREBASE_PROJECT_ID=dev-fixture\nNEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID=12345\n");
      const writeConfig = (project: string) => {
        if (platform === "ios") {
          writeFileSync(path.join(fixtureRoot, "GoogleService-Info.plist"),
            `<plist><dict><key>BUNDLE_ID</key><string>com.hushh.app</string><key>PROJECT_ID</key><string>${project}</string><key>GCM_SENDER_ID</key><string>12345</string><key>GOOGLE_APP_ID</key><string>1:12345:ios:native-fixture</string><key>CLIENT_ID</key><string>fixture.apps.googleusercontent.com</string><key>REVERSED_CLIENT_ID</key><string>com.googleusercontent.apps.fixture</string></dict></plist>`);
        } else {
          writeFileSync(path.join(fixtureRoot, "google-services.json"), JSON.stringify({
            project_info: { project_id: project, project_number: "12345" },
            client: [{ client_info: { android_client_info: { package_name: "com.hussh.app" }, mobilesdk_app_id: "1:12345:android:native-fixture" } }],
          }));
        }
      };
      const commands = [[
        path.join(appRoot, `scripts/native/with-${platform}-native-env.mjs`),
        process.execPath, "scripts/native/sync-native-firebase-configs.mjs", "--platform", platform,
      ]];
      if (platform === "android") {
        // Exercise the actual performance build's Firebase command under the
        // same conflicting shell/overlay fixture as Capacitor's command.
        const perfSource = readFileSync(path.join(process.cwd(), "scripts/perf/android-perf-card.sh"), "utf8");
        const command = perfSource.split(/\r?\n/).find(line => line.includes("scripts/native/sync-native-firebase-configs.mjs"));
        expect(command).toBeDefined();
        const argv = command!.split(">>")[0].trim().split(/\s+/);
        expect(argv[0]).toBe("node");
        commands.push(argv.slice(1));
      }
      const run = (args: string[]) => execFileSync(process.execPath, args, { cwd: appRoot, encoding: "utf8", stdio: "pipe", env: {
        // iOS uses the saved overlay only without an explicit profile; the
        // separate native-build suite protects explicit profile precedence.
        ...process.env, APP_RUNTIME_PROFILE: platform === "ios" ? "" : "prod", NEXT_PUBLIC_FIREBASE_PROJECT_ID: "prod-fixture",
        NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID: "12345",
      } });
      writeConfig("prod-fixture");
      for (const args of commands) expect(() => run(args)).toThrow(/project mismatch/);
      writeConfig("dev-fixture");
      for (const args of commands) expect(run(args)).toContain(`Native Firebase configs ready (${platform};`);
      const scripts = JSON.parse(readFileSync(path.join(process.cwd(), "package.json"), "utf8")).scripts;
      expect(scripts[`cap:sync:${platform}`]).toContain(`with-${platform}-native-env.mjs node ./scripts/native/sync-native-firebase-configs.mjs --platform ${platform}`);
    } finally {
      expect(path.resolve(fixtureRoot).startsWith(realpathSync(tmpdir()) + path.sep)).toBe(true);
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });
  it("matches project and sender while allowing distinct web and native app IDs", () => {
    const expected = { expectedProject: "uat-fixture", expectedSender: "12345" };
    expect(() => validateNativeFirebaseIdentity({ projectId: "uat-fixture", senderId: "12345", nativeAppId: "1:12345:ios:native-app" }, expected)).not.toThrow();
    for (const patch of [{ projectId: "prod-fixture" }, { senderId: "98765" }, { nativeAppId: "1:98765:ios:wrong" }, { nativeAppId: undefined }]) {
      expect(() => validateNativeFirebaseIdentity({ projectId: "uat-fixture", senderId: "12345", nativeAppId: "1:12345:android:own", ...patch }, expected)).toThrow(/mismatch|selected sender/);
    }
  });
  it("runs as a direct Node entrypoint on the host platform", () => {
    const fixtureRoot = mkdtempSync(
      path.join(tmpdir(), "hushh-native-firebase-cli-"),
    );
    const appRoot = path.join(fixtureRoot, "hushh-webapp");
    const destination = path.join(
      appRoot,
      "android",
      "app",
      "google-services.json",
    );
    const scriptPath = path.join(
      process.cwd(),
      "scripts",
      "native",
      "sync-native-firebase-configs.mjs",
    );

    try {
      mkdirSync(appRoot, { recursive: true });
      writeFileSync(path.join(appRoot, "capacitor.config.ts"), "export {};\n");
      writeFileSync(
        path.join(fixtureRoot, "google-services.json"),
        JSON.stringify({
          project_info: { project_id: "fixture-project" },
          client: [
            {
              client_info: {
                android_client_info: { package_name: "com.hussh.app" },
              },
            },
          ],
        }),
      );

      const output = execFileSync(
        process.execPath,
        [scriptPath, "--platform", "android"],
        {
          cwd: appRoot,
          encoding: "utf8",
          stdio: "pipe",
        },
      );

      expect(output).toContain("Native Firebase configs ready (android;");
      expect(JSON.parse(readFileSync(destination, "utf8"))).toMatchObject({
        project_info: { project_id: "fixture-project" },
        client: [
          {
            client_info: {
              android_client_info: { package_name: "com.hussh.app" },
            },
          },
        ],
      });
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  it("accepts the app-scoped Android Firebase artifact used by Capacitor", () => {
    const fixtureRoot = mkdtempSync(
      path.join(tmpdir(), "hushh-native-firebase-app-scoped-"),
    );
    const appRoot = path.join(fixtureRoot, "hushh-webapp");
    const source = path.join(
      appRoot,
      "android",
      "app",
      "google-services.json",
    );
    const scriptPath = path.join(
      process.cwd(),
      "scripts",
      "native",
      "sync-native-firebase-configs.mjs",
    );

    try {
      mkdirSync(path.dirname(source), { recursive: true });
      writeFileSync(path.join(appRoot, "capacitor.config.ts"), "export {};\n");
      writeFileSync(
        source,
        JSON.stringify({
          project_info: { project_id: "app-scoped-fixture" },
          client: [
            {
              client_info: {
                android_client_info: { package_name: "com.hussh.app" },
              },
            },
          ],
        }),
      );

      execFileSync(process.execPath, [scriptPath, "--platform", "android"], {
        cwd: appRoot,
        encoding: "utf8",
        stdio: "pipe",
      });

      expect(JSON.parse(readFileSync(source, "utf8"))).toMatchObject({
        project_info: { project_id: "app-scoped-fixture" },
      });
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });
});

describe("native Firebase selected project guard", () => {
  it.each(["ios", "android"])("refuses a foreign %s project before copying", (platform) => {
    const root = mkdtempSync(path.join(tmpdir(), "native-project-guard-"));
    const appRoot = path.join(root, "app");
    try {
      vi.stubEnv("NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID", "12345");
      mkdirSync(appRoot);
      writeFileSync(path.join(root, "GoogleService-Info.plist"), "<plist><dict><key>BUNDLE_ID</key><string>com.hushh.app</string><key>PROJECT_ID</key><string>foreign-project</string><key>GCM_SENDER_ID</key><string>12345</string><key>GOOGLE_APP_ID</key><string>1:12345:ios:synthetic</string><key>CLIENT_ID</key><string>fixture.apps.googleusercontent.com</string><key>REVERSED_CLIENT_ID</key><string>com.googleusercontent.apps.fixture</string></dict></plist>");
      if (platform === "ios") {
        const info = path.join(appRoot, "ios/App/App/Info.plist");
        mkdirSync(path.dirname(info), { recursive: true });
        copyFileSync(path.join(process.cwd(), "ios/App/App/Info.plist"), info);
      }
      writeFileSync(path.join(root, "google-services.json"), JSON.stringify({ project_info: { project_id: "foreign-project", project_number: "12345" }, client: [{ client_info: { android_client_info: { package_name: "com.hussh.app" }, mobilesdk_app_id: "1:12345:android:synthetic" } }] }));
      expect(() => syncNativeFirebaseConfigs({ appRoot, monorepoRoot: root, platform, expectedProjectId: "selected-project" })).toThrow(/project mismatch/);
      expect(existsSync(path.join(appRoot, "ios/App/App/GoogleService-Info.plist"))).toBe(false);
      expect(existsSync(path.join(appRoot, "android"))).toBe(false);
      expect(() => syncNativeFirebaseConfigs({ appRoot, monorepoRoot: root, platform, expectedProjectId: "foreign-project" })).not.toThrow();
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("prefers project-scoped .env.local.d/firebase/<projectId> configs over a foreign root file", () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "native-project-cache-")));
    const appRoot = path.join(root, "hushh-webapp");
    const info = path.join(appRoot, "ios/App/App/Info.plist");
    const makePlist = (project: string, sender: string, appId: string, client: string) =>
      `<plist version="1.0"><dict><key>BUNDLE_ID</key><string>com.hushh.app</string>` +
      `<key>PROJECT_ID</key><string>${project}</string><key>GCM_SENDER_ID</key><string>${sender}</string>` +
      `<key>GOOGLE_APP_ID</key><string>${appId}</string><key>API_KEY</key><string>synthetic</string>` +
      `<key>CLIENT_ID</key><string>${client}.apps.googleusercontent.com</string>` +
      `<key>REVERSED_CLIENT_ID</key><string>com.googleusercontent.apps.${client}</string></dict></plist>`;
    const makeAndroid = (project: string, sender: string, appId: string) =>
      JSON.stringify({
        project_info: { project_id: project, project_number: sender },
        client: [{ client_info: { android_client_info: { package_name: "com.hussh.app" }, mobilesdk_app_id: appId } }],
      });
    try {
      mkdirSync(path.dirname(info), { recursive: true });
      copyFileSync(path.join(process.cwd(), "ios/App/App/Info.plist"), info);
      // Put Production configs at repo root to prove project cache wins cleanly.
      const prodSpec = LOCAL_FIREBASE_PROJECTS["hushh-pda"];
      const devSpec = LOCAL_FIREBASE_PROJECTS["hushh-pda-dev"];
      const uatSpec = LOCAL_FIREBASE_PROJECTS["hushh-pda-uat"];
      writeFileSync(path.join(root, "GoogleService-Info.plist"), makePlist(prodSpec.projectId, prodSpec.senderId, prodSpec.iosAppId, "1006304528804-prodios"));
      writeFileSync(path.join(root, "google-services.json"), makeAndroid(prodSpec.projectId, prodSpec.senderId, prodSpec.androidAppId));

      writeValidatedNativeFirebaseConfig({
        appRoot,
        spec: devSpec,
        iosPlistContents: makePlist(devSpec.projectId, devSpec.senderId, devSpec.iosAppId, "621416509462-devios"),
        androidJsonContents: makeAndroid(devSpec.projectId, devSpec.senderId, devSpec.androidAppId),
      });
      writeValidatedNativeFirebaseConfig({
        appRoot,
        spec: uatSpec,
        iosPlistContents: makePlist(uatSpec.projectId, uatSpec.senderId, uatSpec.iosAppId, "745506018753-uatios"),
        androidJsonContents: makeAndroid(uatSpec.projectId, uatSpec.senderId, uatSpec.androidAppId),
      });
      expect(existsSync(path.join(appRoot, ".env.local.d/ios/uat-analytics/GoogleService-Info.plist"))).toBe(true);

      // Rejects cross-project contamination on hydration
      expect(() => writeValidatedNativeFirebaseConfig({
        appRoot,
        spec: devSpec,
        iosPlistContents: makePlist(prodSpec.projectId, prodSpec.senderId, prodSpec.iosAppId, "1006304528804-prodios"),
      })).toThrow(/project mismatch/);

      vi.stubEnv("APP_RUNTIME_PROFILE", "dev");
      vi.stubEnv("NEXT_PUBLIC_FIREBASE_PROJECT_ID", devSpec.projectId);
      vi.stubEnv("NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID", devSpec.senderId);
      syncNativeFirebaseConfigs({ appRoot, monorepoRoot: root, platform: "all" });

      expect(readFileSync(path.join(appRoot, "ios/App/App/GoogleService-Info.plist"), "utf8")).toContain("hushh-pda-dev");
      expect(readFileSync(info, "utf8")).toContain("621416509462-devios.apps.googleusercontent.com");
      expect(JSON.parse(readFileSync(path.join(appRoot, "android/app/google-services.json"), "utf8")).project_info.project_id).toBe("hushh-pda-dev");
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
