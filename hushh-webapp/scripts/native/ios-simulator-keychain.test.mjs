import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { verifyIosSimulatorKeychain } from "./ios-simulator-keychain.mjs";

const appPath = "/fixture with spaces/App.app";
const identifier = "TESTTEAM01.com.hushh.app";
const valid = {
  "application-identifier": identifier,
  "keychain-access-groups": [identifier, "TESTTEAM01.com.hussh.app.chatnotifications"],
};

const info = {
  CFBundleIdentifier: "com.hushh.app",
  "CFBundleSupportedPlatforms.0": "iPhoneSimulator",
  CFBundleExecutable: "App",
};

function inspect(entitlements, { fields = info, dump, emptyDict, unsigned, invalidPlist } = {}) {
  const calls = [];
  const plist = Buffer.from("<?xml version='1.0'?><plist></plist>");
  verifyIosSimulatorKeychain(appPath, (tool, args, options) => {
    calls.push([tool, ...args]);
    if (tool === "/usr/bin/codesign") {
      if (unsigned) throw new Error("private tool output");
      return dump === undefined ? plist : Buffer.from(emptyDict ? "[Dict]\n" : "");
    }
    if (tool === "/usr/bin/xcrun") return dump;
    if (args[0] === "-extract") return fields[args[1]];
    if (invalidPlist || !options.input.equals(plist)) throw new Error("private tool output");
    return JSON.stringify(entitlements);
  });
  return calls;
}

test("checks the actual app signature and resolves its signed private Keychain group", () => {
  assert.deepEqual(inspect(valid), [
    ["/usr/bin/codesign", "--verify", appPath],
    ...Object.keys(info).map(key => ["/usr/bin/plutil", "-extract", key, "raw", "-o", "-", appPath + "/Info.plist"]),
    ["/usr/bin/codesign", "-d", "--entitlements", "-", appPath],
    ["/usr/bin/plutil", "-convert", "json", "-o", "-", "-"],
  ]);
});

test("accepts a signed simulator with only embedded Mach-O entitlements", () => {
  const bytes = Buffer.from("<?xml version='1.0'?><plist></plist>");
  for (const encoding of [bytes, Buffer.from(bytes).swap32()]) {
    const dump = encoding.toString("hex").match(/.{8}/g).join(" ") + "\n";
    const addressed = dump.trim().split(/ (?=.{8}$)/).map((line,i) => "0000000101a334" + (i ? "bc" : "9c") + "\t" + line).join("\n");
    const calls = inspect(valid, { dump: addressed, emptyDict: true });
    assert.deepEqual(calls.at(-2), ["/usr/bin/xcrun", "otool", "-X", "-s", "__TEXT", "__entitlements", appPath + "/App"]);
    assert.throws(() => inspect({}, { dump }), /private Keychain/);
  }
});

test("rejects foreign or device bundles and wrong executable paths", () => {
  for (const wrong of [
    { CFBundleIdentifier: "com.hushh.app.other" },
    { "CFBundleSupportedPlatforms.0": "iPhoneOS" },
    { CFBundleExecutable: "../other" },
    { CFBundleExecutable: "AnotherApp" },
  ]) {
    assert.throws(() => inspect(valid, { fields: { ...info, ...wrong } }), /IOS_APP_PATH/);
  }
});

test("unsigned, empty and unreadable signatures give safe simulator rebuild guidance", () => {
  for (const [options, reason] of [
    [{ unsigned: true }, /unsigned/],
    [{ dump: "" }, /signed Keychain entitlements/],
    [{ dump: "private tool output" }, /signed Keychain entitlements/],
    [{ invalidPlist: true }, /signed Keychain entitlements/],
  ]) {
    assert.throws(() => inspect(valid, options), error => {
      assert.match(error.message, reason);
      assert.match(error.message, /simulator.*CODE_SIGNING_ALLOWED=YES CODE_SIGN_IDENTITY=-/);
      assert.doesNotMatch(error.message, /private tool output|fixture/);
      return true;
    });
  }
});

test("rejects absent, foreign, unresolved or shared-only Keychain authority", () => {
  for (const signed of [
    {},
    { "application-identifier": identifier },
    { ...valid, "keychain-access-groups": identifier },
    { ...valid, "keychain-access-groups": ["OTHERTEAM1.com.hushh.app"] },
    { ...valid, "keychain-access-groups": [valid["keychain-access-groups"][1]] },
    ...["TESTTEAM01.com.hushh.app.other", "$(AppIdentifierPrefix)com.hushh.app", "*.com.hushh.app"]
      .map(id => ({ "application-identifier": id, "keychain-access-groups": [id] })),
  ]) {
    assert.throws(() => inspect(signed), /private Keychain.*-34018.*App\/App.entitlements/);
  }
});

const script = name => readFileSync(new URL(name, import.meta.url), "utf8");
test("both audit runners preflight new and reused apps before simulator changes", () => {
  for (const name of ["ios-route-audit.mjs", "ios-ui-interaction-audit.mjs"]) {
    const source = script(name);
    assert.match(source, /"-sdk", "iphonesimulator",\s+"CODE_SIGNING_ALLOWED=YES",\s+"CODE_SIGN_IDENTITY=-"/);
    assert.match(source, /"-configuration", "Debug"/);
    assert.match(source, /const appPath = iosAuditAppPath\(derivedDataPath, skipBuild, process.env.IOS_APP_PATH\)/);
    assert.match(source, /if \(!skipBuild\) buildApp\(\);\s*verify(?:PrebuiltNativeEnvironment|AuditApp)\([^;]*;\s*verifyIosSimulatorKeychain\(appPath\);\s*ensureSimulatorBooted\(\);/);
    assert.match(source, /verifyPrebuiltNativeEnvironment\(\{ appPath, env: process.env \}\)/);
    assert.match(source, /"simctl", "install", simulatorDevice, appPath/);
  }
  const runner = script("ios-test.sh");
  assert.ok(runner.includes('if [[ "$SDK" != "iphonesimulator" ]]'));
  assert.ok(runner.includes("CODE_SIGNING_ALLOWED=YES CODE_SIGN_IDENTITY=-"));

});

test("continuity checks the installed main app in place before launch", () => {
  const source = script("ios-continuity-local.mjs");
  assert.match(source, /appPath = run\("xcrun", \["simctl", "get_app_container"/);
  assert.match(source, /if \(BUNDLE_ID === "com.hushh.app"\)\s*{\s*try\s*{\s*verifyIosSimulatorKeychain\(appPath\)/);
  assert.ok(source.indexOf("verifyIosSimulatorKeychain(appPath)") < source.indexOf('"simctl", "launch"'));
  assert.doesNotMatch(source, /"simctl", "(uninstall|install|erase)"/);
});
