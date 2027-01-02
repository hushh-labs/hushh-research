import { execFileSync } from "node:child_process";
import path from "node:path";

const options = { stdio: ["pipe", "pipe", "pipe"], timeout: 10_000 };
const rebuild = "Rebuild the App simulator target with CODE_SIGNING_ALLOWED=YES CODE_SIGN_IDENTITY=- and App/App.entitlements.";

// Simulator builds can carry the entitlement plist in the signed executable
// even when codesign reports an empty dictionary. -X omits headers, but
// each line still starts with the virtual address on current Xcode versions.
function embeddedEntitlements(run, executable) {
  const dump = run("/usr/bin/xcrun", ["otool", "-X", "-s", "__TEXT", "__entitlements", executable],
    { ...options, encoding: "utf8" }).trim();
  const hex = dump.replace(/^[0-9a-f]{16}\t/gim, "").replace(/\s/g, "");
  if (!/^(?:[0-9a-f]{2})+$/i.test(hex)) throw new Error();
  const bytes = Buffer.from(hex, "hex");
  // Some otool versions display little-endian words rather than byte pairs.
  const reversedHeader = Buffer.from(bytes.subarray(0, 4)).reverse().toString();
  if (["<?xm", "<pli", "bpli"].includes(reversedHeader)) {
    bytes.subarray(0, bytes.length - bytes.length % 4).swap32();
  }
  return bytes;
}

export function verifyIosSimulatorKeychain(appPath, run = execFileSync) {
  const bundle = path.resolve(appPath);
  try {
    run("/usr/bin/codesign", ["--verify", bundle], options);
  } catch {
    throw new Error(`The iOS simulator app is unsigned or its signature could not be verified. ${rebuild}`);
  }

  try {
    const field = key => run("/usr/bin/plutil",
      ["-extract", key, "raw", "-o", "-", path.join(bundle, "Info.plist")],
      { ...options, encoding: "utf8" }).trim();
    if (!bundle.endsWith(".app") || field("CFBundleIdentifier") !== "com.hushh.app" ||
        field("CFBundleSupportedPlatforms.0") !== "iPhoneSimulator" || field("CFBundleExecutable") !== "App") {
      throw new Error();
    }
  } catch {
    throw new Error("Expected the com.hushh.app simulator App.app. Check IOS_APP_PATH and the selected build target.");
  }

  let signed;
  try {
    const blob = run("/usr/bin/codesign", ["-d", "--entitlements", "-", bundle], options);
    const plist = !blob.length || blob.toString().trim() === "[Dict]"
      ? embeddedEntitlements(run, path.join(bundle, "App"))
      : blob;
    signed = JSON.parse(run("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], {
      ...options, input: plist, encoding: "utf8",
    }));
  } catch {
    throw new Error(`Cannot read the iOS simulator app’s signed Keychain entitlements (OSStatus -34018 risk). ${rebuild}`);
  }

  const identifier = signed?.["application-identifier"];
  const groups = signed?.["keychain-access-groups"];
  if (typeof identifier !== "string" || !/^[A-Za-z0-9]+\.com\.hushh\.app$/.test(identifier) ||
      !Array.isArray(groups) || !groups.includes(identifier)) {
    throw new Error(`The iOS simulator app lacks its private Keychain access group for com.hushh.app (OSStatus -34018). ${rebuild}`);
  }
}
