import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { UAT_IOS_ANALYTICS_APP_ID, SHARED_IOS_FIREBASE_RESOURCE } from "./ios-firebase-config.mjs";
import { iosAuditAppPath, verifyExplicitUatContinuity, verifyPrebuiltNativeEnvironment } from "./native-build-environment.mjs";

const env = {
  APP_RUNTIME_PROFILE: "uat",
  NEXT_PUBLIC_BACKEND_URL: "https://fixture.example",
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: "hushh-pda-uat",
};
const plugins = Object.fromEntries([
  "HushhRuntime", "HushhVault", "HushhConsent", "Kai", "HushhNotifications",
  "PersonalKnowledgeModel", "HushhAccount", "HushhSync",
].map(name => [name, { backendUrl: env.NEXT_PUBLIC_BACKEND_URL }]));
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
  writeFileSync(path.join(appPath, "capacitor.config.json"), JSON.stringify({ plugins }));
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

test("only an explicit reuse can select an app outside Debug simulator products", () => {
  const derived = "/fixture/Derived Data";
  const built = path.join(derived, "Build/Products/Debug-iphonesimulator/App.app");
  const other = "/stale/App.app";
  assert.equal(iosAuditAppPath(derived, false, other), built);
  assert.equal(iosAuditAppPath(derived, true, other), other);
  assert.equal(iosAuditAppPath(derived, true), built);
});

test("rejects each missing UAT backend even if the remaining plugins agree", t => {
  const input = fixture(t);
  for (const name of Object.keys(plugins)) {
    const partial = { ...plugins };
    delete partial[name];
    writeFileSync(path.join(input.appPath, "capacitor.config.json"), JSON.stringify({ plugins: partial }));
    assert.throws(() => verifyPrebuiltNativeEnvironment(input), /rebuild the app/);
  }
});

test("explicit UAT continuity checks the installed client and endpoint without opting Dev in", t => {
  const input = fixture(t);
  const selected = {
    ...env, NEXT_PUBLIC_APP_URL: "https://web.example", NEXT_PUBLIC_FIREBASE_APP_ID: "fixture",
    NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: "fixture.example", NEXT_PUBLIC_FIREBASE_API_KEY: "fixture",
    NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID: "fixture",
  };
  verifyExplicitUatContinuity({ ...input, env: selected });
  assert.throws(() => verifyExplicitUatContinuity({
    ...input, env: { ...selected, APP_RUNTIME_PROFILE: "uat-remote", NEXT_PUBLIC_BACKEND_URL: "https://rotated.example" },
  }), /rebuild the app/);
  const staleInput = fixture(t, { identity: stale, gid: stale, callback: stale });
  assert.throws(() => verifyExplicitUatContinuity({ ...staleInput, env: selected }), /rebuild the app/);
  verifyExplicitUatContinuity({ ...staleInput, env: {} });
  verifyExplicitUatContinuity({ ...staleInput, env: { APP_RUNTIME_PROFILE: "dev", NEXT_PUBLIC_APP_ENV: "uat" } });
});
