#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateNativeFirebaseIdentity } from "./native-firebase-identity.mjs";
import { bindIosFirebaseBridges } from "./ios-firebase-bridge.mjs";
import { iosFirebaseField, readUatIosAnalyticsPlist, SHARED_IOS_FIREBASE_RESOURCE, UAT_IOS_ANALYTICS_APP_ID, verifySharedIosFirebasePlist } from "./ios-firebase-config.mjs";

function resolveAppRoot(cwd = process.cwd()) {
  if (fs.existsSync(path.join(cwd, "capacitor.config.ts"))) {
    return cwd;
  }
  const nested = path.join(cwd, "hushh-webapp");
  if (fs.existsSync(path.join(nested, "capacitor.config.ts"))) {
    return nested;
  }
  return cwd;
}

function firstExisting(candidates) {
  return candidates.find((candidate) => fs.existsSync(candidate)) || "";
}

const FIREBASE_PROJECT_ID_PATTERN = /^[a-z][a-z0-9-]{3,62}$/;

export function resolveFirebaseCachePath(appRoot, expectedProjectId, filename) {
  const project = String(expectedProjectId || "").trim();
  if (!FIREBASE_PROJECT_ID_PATTERN.test(project)) return "";
  return path.join(appRoot, ".env.local.d", "firebase", project, filename);
}

export function resolveIosFirebasePlist(
  appRoot,
  monorepoRoot = path.resolve(appRoot, ".."),
  expectedProjectId = "",
) {
  const cached = resolveFirebaseCachePath(appRoot, expectedProjectId, "GoogleService-Info.plist");
  return firstExisting([
    ...(cached ? [cached] : []),
    path.join(monorepoRoot, "GoogleService-Info.plist"),
    path.join(appRoot, "GoogleService-Info.plist"),
  ]);
}

export function resolveAndroidFirebaseConfig(
  appRoot,
  monorepoRoot = path.resolve(appRoot, ".."),
  expectedProjectId = "",
) {
  const cached = resolveFirebaseCachePath(appRoot, expectedProjectId, "google-services.json");
  return firstExisting([
    ...(cached ? [cached] : []),
    path.join(monorepoRoot, "google-services.json"),
    path.join(monorepoRoot, "android/app/google-services.json"),
    path.join(appRoot, "android/app/google-services.json"),
    path.join(appRoot, "google-services.json"),
  ]);
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function androidPackageNames(filePath) {
  try {
    const payload = readJson(filePath);
    return new Set(
      (payload.client || [])
        .map((client) => client.client_info?.android_client_info?.package_name)
        .filter(Boolean)
    );
  } catch {
    return new Set();
  }
}

function iosBundleId(filePath) {
  const source = fs.readFileSync(filePath, "utf8");
  return source.match(/<key>BUNDLE_ID<\/key>\s*<string>([^<]+)<\/string>/)?.[1] || "";
}

function copyIfDifferent(sourcePath, destinationPath) {
  fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
  const source = fs.readFileSync(sourcePath);
  const current = fs.existsSync(destinationPath)
    ? fs.readFileSync(destinationPath)
    : null;
  if (current && Buffer.compare(source, current) === 0) {
    return false;
  }
  fs.copyFileSync(sourcePath, destinationPath);
  return true;
}

export function syncNativeFirebaseConfigs({
  appRoot = resolveAppRoot(),
  monorepoRoot = path.resolve(appRoot, ".."),
  platform = "all",
  expectedProjectId = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
} = {}) {
  if (!["all", "ios", "android"].includes(platform)) {
    throw new Error(`Unsupported native Firebase platform: ${platform}`);
  }

  const includeIos = platform === "all" || platform === "ios";
  const includeAndroid = platform === "all" || platform === "android";
  const expectedProject = expectedProjectId?.trim();
  const iosSource = resolveIosFirebasePlist(appRoot, monorepoRoot, expectedProject);
  const androidSource = resolveAndroidFirebaseConfig(appRoot, monorepoRoot, expectedProject);

  if (includeIos && !iosSource) {
    throw new Error("Missing root GoogleService-Info.plist for iOS native build.");
  }
  if (includeAndroid && !androidSource) {
    throw new Error(
      "Missing google-services.json for Android native build.",
    );
  }

  const bundleId = includeIos ? iosBundleId(iosSource) : "";
  if (includeIos && bundleId !== "com.hushh.app") {
    throw new Error(
      `iOS Firebase config bundle id is ${bundleId}; expected com.hushh.app.`
    );
  }

  // Android ships as com.hussh.app; only iOS is com.hushh.app. This check used
  // the iOS bundle id, so it accepted a google-services.json with no client for
  // the package Android actually builds as, and Gradle then failed at
  // processDebugGoogleServices with "No matching client found".
  const packages = includeAndroid ? androidPackageNames(androidSource) : new Set();
  if (includeAndroid && !packages.has("com.hussh.app")) {
    throw new Error(
      "Android Firebase config does not contain package_name com.hussh.app."
    );
  }

  const expectedSender = process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID?.trim();
  const profile = process.env.APP_RUNTIME_PROFILE?.trim();
  if (["uat", "dev", "prod", "production"].includes(profile) && (!expectedProject || !expectedSender)) {
    throw new Error("Hosted native builds require an explicit Firebase project and sender.");
  }
  if (includeIos) {
    const plist = fs.readFileSync(iosSource, "utf8");
    const field = key => iosFirebaseField(plist, key);
    const nativeAppId = field("GOOGLE_APP_ID");
    validateNativeFirebaseIdentity({ projectId: field("PROJECT_ID"), senderId: field("GCM_SENDER_ID"), nativeAppId }, { expectedProject, expectedSender });
    // AppDelegate requires the nested identity whenever this is the default app.
    if (nativeAppId === UAT_IOS_ANALYTICS_APP_ID && profile !== "uat") {
      throw new Error("UAT iOS Firebase requires the uat runtime profile. Run npm run ios:prepare:uat.");
    }
  }
  if (includeAndroid && expectedProject) {
    const payload = readJson(androidSource);
    const client = (payload.client || []).find(item => item.client_info?.android_client_info?.package_name === "com.hussh.app");
    validateNativeFirebaseIdentity({ projectId: payload.project_info?.project_id, senderId: payload.project_info?.project_number, nativeAppId: client?.client_info?.mobilesdk_app_id }, { expectedProject, expectedSender });
  }

  const iosDestination = path.join(
    appRoot,
    "ios/App/App/GoogleService-Info.plist"
  );
  const androidDestination = path.join(appRoot, "android/app/google-services.json");

  // Dev also labels product events "uat"; only the UAT build profile owns this
  // stream and its separate native identity resource.
  const isolateIosAnalytics = includeIos && profile === "uat";
  const sharedDestination = path.join(path.dirname(iosDestination), SHARED_IOS_FIREBASE_RESOURCE);
  let defaultIosSource = iosSource;
  if (isolateIosAnalytics) {
    defaultIosSource = readUatIosAnalyticsPlist(appRoot);
    verifySharedIosFirebasePlist(iosSource);
    bindIosFirebaseBridges(appRoot);
  }
  let iosGoogleSignInUpdated = false;
  if (includeIos) {
    try {
      iosGoogleSignInUpdated = execFileSync("python3", [
        path.join(path.dirname(fileURLToPath(import.meta.url)), "sync-ios-google-signin.py"),
        iosSource, path.join(appRoot, "ios/App/App/Info.plist"),
      ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim() === "updated";
    } catch (error) {
      if (error.code === "ENOENT") throw new Error("iOS Google sign-in sync requires Python 3.");
      const detail = error.stderr?.toString().trim();
      if (detail) throw new Error(detail);
      throw error;
    }
  }
  if (isolateIosAnalytics) copyIfDifferent(iosSource, sharedDestination);
  const iosCopied = includeIos ? copyIfDifferent(defaultIosSource, iosDestination) : false;
  if (includeIos && !isolateIosAnalytics) fs.rmSync(sharedDestination, { force: true });
  const androidCopied = includeAndroid ? copyIfDifferent(androidSource, androidDestination) : false;

  return {
    iosCopied,
    iosGoogleSignInUpdated,
    androidCopied,
    iosDestination,
    androidDestination,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  try {
    const platformIndex = process.argv.indexOf("--platform");
    const platform = platformIndex >= 0 ? process.argv[platformIndex + 1] : "all";
    const result = syncNativeFirebaseConfigs({ platform });
    console.log(
      `Native Firebase configs ready (${platform}; iOS ${result.iosCopied || result.iosGoogleSignInUpdated ? "updated" : "current"}, Android ${
        result.androidCopied ? "updated" : "current"
      }).`
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
