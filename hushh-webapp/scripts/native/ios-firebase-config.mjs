import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { get } from "node:https";
import path from "node:path";

export const UAT_IOS_ANALYTICS_APP_ID = "1:745506018753:ios:efea0fede200b1d1778b40";
const SHARED_IOS_AUTH_APP_ID = UAT_IOS_ANALYTICS_APP_ID;
export const SHARED_IOS_FIREBASE_RESOURCE = "FirebaseIdentity/GoogleService-Info.plist";
const analyticsPlist = (appRoot) => path.join(appRoot, ".env.local.d/ios/uat-analytics/GoogleService-Info.plist");

export function iosFirebaseField(plist, key) {
  const fields = [...plist.matchAll(new RegExp(`<key>${key}</key>\\s*<string>([^<]+)</string>`, "g"))];
  return fields.length === 1 ? fields[0][1] : "";
}

export function installedIosFirebaseField(plistPath, key) {
  const plist = fs.readFileSync(plistPath);
  return plist.subarray(0, 8).toString("ascii") === "bplist00"
    ? execFileSync("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", plistPath], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000,
    }).trim()
    : iosFirebaseField(plist.toString("utf8"), key);
}

export function verifyBundledIosUatFirebase(appPath) {
  const analytics = path.join(appPath, "GoogleService-Info.plist");
  const identity = path.join(appPath, SHARED_IOS_FIREBASE_RESOURCE);
  if (installedIosFirebaseField(analytics, "PROJECT_ID") !== "hushh-pda-uat" ||
      installedIosFirebaseField(analytics, "GOOGLE_APP_ID") !== UAT_IOS_ANALYTICS_APP_ID ||
      installedIosFirebaseField(identity, "PROJECT_ID") !== "hushh-pda-uat" ||
      installedIosFirebaseField(identity, "GOOGLE_APP_ID") !== SHARED_IOS_AUTH_APP_ID ||
      installedIosFirebaseField(identity, "GCM_SENDER_ID") !== "745506018753" ||
      !installedIosFirebaseField(identity, "CLIENT_ID")) {
    throw new Error("UAT iOS bundle does not contain the required Analytics and shared Firebase identities.");
  }
}

function verifyIosFirebasePlist(plist, { project, sender, appId, requiresOAuth = false }) {
  const field = (key) => iosFirebaseField(plist, key);
  if (field("PROJECT_ID") !== project || field("GCM_SENDER_ID") !== sender ||
      field("GOOGLE_APP_ID") !== appId || field("BUNDLE_ID") !== "com.hushh.app" ||
      !field("API_KEY") || (requiresOAuth && (!field("CLIENT_ID") || !field("REVERSED_CLIENT_ID")))) {
    throw new Error(`Refusing UAT iOS archive: invalid Firebase plist for ${project}.`);
  }
}

export function readUatIosAnalyticsPlist(appRoot) {
  const location = analyticsPlist(appRoot);
  if (!fs.existsSync(location)) {
    throw new Error("UAT iOS build requires .env.local.d/ios/uat-analytics/GoogleService-Info.plist.");
  }
  const plist = fs.readFileSync(location, "utf8");
  verifyIosFirebasePlist(plist, { project: "hushh-pda-uat", sender: "745506018753", appId: UAT_IOS_ANALYTICS_APP_ID });
  return location;
}

export function verifySharedIosFirebasePlist(location) {
  verifyIosFirebasePlist(fs.readFileSync(location, "utf8"), {
    project: "hushh-pda-uat", sender: "745506018753", appId: SHARED_IOS_AUTH_APP_ID, requiresOAuth: true,
  });
}

// Only the prebuilt UAT verifier calls this. The default plist owns analytics.
// Use plistlib as in sync-ios-google-signin.py for both XML and binary Info.plist.
export function verifyPrebuiltIosSignIn(appPath, source) {
  verifySharedIosFirebasePlist(source);
  const client = installedIosFirebaseField(source, "CLIENT_ID");
  const reverse = client.split(".").reverse().join(".");
  const identity = path.join(appPath, SHARED_IOS_FIREBASE_RESOURCE);
  if (!/^[a-zA-Z0-9_-]+\.apps\.googleusercontent\.com$/.test(client) ||
      installedIosFirebaseField(source, "REVERSED_CLIENT_ID") !== reverse ||
      installedIosFirebaseField(identity, "CLIENT_ID") !== client ||
      installedIosFirebaseField(identity, "REVERSED_CLIENT_ID") !== reverse) {
    throw new Error("UAT iOS Google identity mismatch.");
  }

  const [gid, types] = JSON.parse(execFileSync("python3", ["-I", "-B", "-c", `
import json, plistlib, sys
with open(sys.argv[1], "rb") as file:
    info = plistlib.load(file)
print(json.dumps([info.get("GIDClientID"), info.get("CFBundleURLTypes")]))
`, path.join(appPath, "Info.plist")], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 }));
  if (!Array.isArray(types) || types.some(entry => !Array.isArray(entry?.CFBundleURLSchemes) ||
      entry.CFBundleURLSchemes.some(scheme => typeof scheme !== "string"))) {
    throw new Error("Invalid UAT iOS callback declaration.");
  }
  const callbacks = types.filter(entry => entry.CFBundleURLName !== "Hussh private Google connector")
    .flatMap(entry => entry.CFBundleURLSchemes)
    .filter(scheme => scheme.startsWith("com.googleusercontent.apps."));
  if (gid !== client || callbacks.length !== 1 || callbacks[0] !== reverse) {
    throw new Error("UAT iOS Google callback mismatch.");
  }
}

async function readFirebaseClientConfig(token) {
  const app = encodeURIComponent(UAT_IOS_ANALYTICS_APP_ID);
  const url = `https://firebase.googleapis.com/v1beta1/projects/hushh-pda-uat/iosApps/${app}/config`;
  const response = await new Promise((resolve, reject) => {
    get(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) }, resolve)
      .once("error", reject);
  });
  if (response.statusCode !== 200) {
    response.destroy();
    throw new Error("Firebase config read refused");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > 40_960) throw new Error("Firebase config response exceeded its limit");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export async function ensureUatIosAnalyticsPlist(appRoot) {
  const location = analyticsPlist(appRoot);
  if (!fs.existsSync(location) && process.env.GITHUB_ACTIONS === "true" && process.env.GOOGLE_GHA_CREDS_PATH) {
    let plist;
    try {
      // Reuse this job's existing WIF identity. This fixed Firebase GET reads
      // public client configuration only and starts no Analytics or BigQuery job.
      const token = execFileSync("gcloud", ["auth", "print-access-token"], {
        encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20_000,
      }).trim();
      if (!token) throw new Error("empty token");
      const { configFileContents } = await readFirebaseClientConfig(token);
      if (typeof configFileContents !== "string" || configFileContents.length > 32_768) {
        throw new Error("unexpected config response");
      }
      plist = Buffer.from(configFileContents, "base64").toString("utf8");
    } catch {
      throw new Error("UAT iOS release identity could not read the dedicated Firebase Analytics client config.");
    }
    verifyIosFirebasePlist(plist, { project: "hushh-pda-uat", sender: "745506018753", appId: UAT_IOS_ANALYTICS_APP_ID });
    fs.mkdirSync(path.dirname(location), { recursive: true, mode: 0o700 });
    fs.writeFileSync(location, plist, { mode: 0o600, flag: "wx" });
  }
  return readUatIosAnalyticsPlist(appRoot);
}
