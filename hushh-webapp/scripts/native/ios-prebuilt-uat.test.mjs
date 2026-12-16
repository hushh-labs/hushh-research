import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { UAT_IOS_ANALYTICS_APP_ID, SHARED_IOS_FIREBASE_RESOURCE } from "./ios-firebase-config.mjs";
import { verifyPrebuiltNativeEnvironment } from "./native-build-environment.mjs";

const env = {
  APP_RUNTIME_PROFILE: "uat",
  NEXT_PUBLIC_BACKEND_URL: "https://fixture.example",
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: "hushh-pda-uat",
};
const current = "synthetic-current.apps.googleusercontent.com";
const stale = "synthetic-stale.apps.googleusercontent.com";
const reverse = client => client.split(".").reverse().join(".");
const plist = (client, scheme = reverse(client)) => `<plist version="1.0"><dict>
  <key>PROJECT_ID</key><string>${env.NEXT_PUBLIC_FIREBASE_PROJECT_ID}</string>
  <key>GOOGLE_APP_ID</key><string>${UAT_IOS_ANALYTICS_APP_ID}</string>
  <key>GCM_SENDER_ID</key><string>${UAT_IOS_ANALYTICS_APP_ID.split(":")[1]}</string>
  <key>BUNDLE_ID</key><string>com.hushh.app</string><key>API_KEY</key><string>synthetic</string>
  <key>CLIENT_ID</key><string>${client}</string>
  <key>REVERSED_CLIENT_ID</key><string>${scheme}</string>
</dict></plist>`;

function fixture(t, { source = current, identity = current, gid = current, callback = current, connector = stale,
  identityScheme, binary = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "ios-prebuilt-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const appRoot = path.join(root, "hushh-webapp");
  const appPath = path.join(appRoot, "build/App.app");
  const shared = path.join(appPath, SHARED_IOS_FIREBASE_RESOURCE);
  mkdirSync(path.dirname(shared), { recursive: true });
  if (source) writeFileSync(path.join(root, "GoogleService-Info.plist"), plist(source));
  writeFileSync(path.join(appPath, "GoogleService-Info.plist"), plist(stale));
  writeFileSync(shared, plist(identity, identityScheme));
  writeFileSync(path.join(appPath, "capacitor.config.json"), JSON.stringify({
    plugins: { One: { backendUrl: env.NEXT_PUBLIC_BACKEND_URL } },
  }));
  const info = `<plist version="1.0"><dict>
    <key>GIDClientID</key><string>${gid}</string>
    <key>CFBundleURLTypes</key><array>
      <dict><key>CFBundleURLSchemes</key><array><string>example</string><string>${reverse(callback)}</string></array></dict>
      <dict><key>CFBundleURLName</key><string>Hussh private Google connector</string>
        <key>CFBundleURLSchemes</key><array><string>${reverse(connector)}</string></array></dict>
    </array></dict></plist>`;
  writeFileSync(path.join(appPath, "Info.plist"), binary ? execFileSync("python3", ["-I", "-B", "-c",
    "import plistlib,sys; sys.stdout.buffer.write(plistlib.dumps(plistlib.loads(sys.stdin.buffer.read()),fmt=plistlib.FMT_BINARY))"],
  { input: info }) : info);
  return { appPath, env, appRoot };
}

test("uses the build source ahead of a webapp fallback and independent analytics and connector clients", t => {
  const input = fixture(t, { binary: true });
  writeFileSync(path.join(input.appRoot, "GoogleService-Info.plist"), plist(stale));
  verifyPrebuiltNativeEnvironment(input);
});

test("accepts the webapp fallback when the monorepo source is absent", t => {
  const input = fixture(t, { source: null });
  writeFileSync(path.join(input.appRoot, "GoogleService-Info.plist"), plist(current));
  verifyPrebuiltNativeEnvironment(input);
});

test("leaves non-UAT prebuilt verification independent of the OAuth source", t => {
  const input = fixture(t, { source: null, gid: stale });
  verifyPrebuiltNativeEnvironment({ ...input, env: { ...env, APP_RUNTIME_PROFILE: "dev" } });
});

for (const [name, overrides] of Object.entries({
  "missing source": { source: null },
  "same-project stale bundle": { identity: stale, gid: stale, callback: stale },
  "stale shared client": { identity: stale },
  "stale shared reverse scheme": { identityScheme: reverse(stale) },
  "stale GIDClientID": { gid: stale },
  "callback present only on the connector": { callback: stale, connector: current },
})) {
  test(`rejects ${name} with a sanitized error`, t => {
    const input = fixture(t, overrides);
    assert.throws(() => verifyPrebuiltNativeEnvironment(input), {
      message: "Prebuilt native identity cannot be verified against the selected profile; rebuild the app.",
    });
  });
}
