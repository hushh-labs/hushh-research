#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/**
 * Hydrate untracked per-environment native Firebase client configs into
 * `.env.local.d/firebase/<projectId>/` using local Google Cloud Application
 * Default Credentials (ADC).
 *
 * Fetches only public Firebase client configurations (GoogleService-Info.plist
 * and google-services.json) via read-only Firebase REST GET endpoints, validates
 * each artifact against its expected project/sender/app identity, and writes
 * atomically with 0600 permissions. Never prints tokens or mutates gcloud config.
 *
 * Usage:
 *   npm run native:firebase:hydrate
 *   node ./scripts/native/hydrate-local-firebase-configs.mjs --project hushh-pda-dev
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { get } from "node:https";
import { fileURLToPath, pathToFileURL } from "node:url";
import { iosFirebaseField } from "./ios-firebase-config.mjs";
import { validateNativeFirebaseIdentity } from "./native-firebase-identity.mjs";
import { resolveFirebaseCachePath } from "./sync-native-firebase-configs.mjs";

const MAX_CONFIG_BYTES = 65_536;

export const LOCAL_FIREBASE_PROJECTS = Object.freeze({
  "hushh-pda-dev": Object.freeze({
    projectId: "hushh-pda-dev",
    senderId: "621416509462",
    iosAppId: "1:621416509462:ios:a85bce1a2e4ed1230a8537",
    androidAppId: "1:621416509462:android:4ddc746e72cc2ea60a8537",
  }),
  "hushh-pda-uat": Object.freeze({
    projectId: "hushh-pda-uat",
    senderId: "745506018753",
    iosAppId: "1:745506018753:ios:efea0fede200b1d1778b40",
    androidAppId: "1:745506018753:android:8de7373c596e4eb1778b40",
  }),
  "hushh-pda": Object.freeze({
    projectId: "hushh-pda",
    senderId: "1006304528804",
    iosAppId: "1:1006304528804:ios:eb2720b5eda7da4bcfd931",
    androidAppId: "1:1006304528804:android:55bde832bb50240acfd931",
  }),
});

function resolveAppRoot(cwd = process.cwd()) {
  if (fs.existsSync(path.join(cwd, "capacitor.config.ts"))) return cwd;
  const nested = path.join(cwd, "hushh-webapp");
  if (fs.existsSync(path.join(nested, "capacitor.config.ts"))) return nested;
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
}

function findGcloudBinary() {
  const home = os.homedir();
  const candidates = [
    path.join(home, "google-cloud-sdk/bin/gcloud"),
    "/opt/homebrew/share/google-cloud-sdk/bin/gcloud",
    "/usr/local/share/google-cloud-sdk/bin/gcloud",
    "/opt/homebrew/bin/gcloud",
    "gcloud",
  ];
  for (const candidate of candidates) {
    if (candidate === "gcloud" || fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return "gcloud";
}

function printAdcAccessToken() {
  try {
    const token = execFileSync(
      findGcloudBinary(),
      ["auth", "application-default", "print-access-token"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20_000 },
    ).trim();
    if (!token) throw new Error("empty token");
    return token;
  } catch {
    throw new Error(
      "Could not obtain local Google Cloud ADC access token. Run `gcloud auth application-default login` first.",
    );
  }
}

async function fetchFirebaseConfigFile({ token, projectId, resourceType, appId }) {
  const encodedApp = encodeURIComponent(appId);
  const url = `https://firebase.googleapis.com/v1beta1/projects/${projectId}/${resourceType}/${encodedApp}/config`;
  const response = await new Promise((resolve, reject) => {
    get(
      url,
      {
        headers: {
          authorization: `Bearer ${token}`,
          "x-goog-user-project": projectId,
        },
        signal: AbortSignal.timeout(15_000),
      },
      resolve,
    ).once("error", reject);
  });
  if (response.statusCode !== 200) {
    response.destroy();
    throw new Error(`Firebase config GET failed for ${projectId} (${resourceType}, HTTP ${response.statusCode}).`);
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response) {
    bytes += chunk.length;
    if (bytes > MAX_CONFIG_BYTES) {
      throw new Error(`Firebase config response exceeded size limit for ${projectId}.`);
    }
    chunks.push(chunk);
  }
  const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (typeof payload.configFileContents !== "string" || payload.configFileContents.length === 0) {
    throw new Error(`Firebase config payload missing configFileContents for ${projectId}.`);
  }
  return Buffer.from(payload.configFileContents, "base64").toString("utf8");
}

function writeAtomicPrivate(destination, contents) {
  fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  const tempPath = `${destination}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tempPath, contents, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tempPath, destination);
  } finally {
    if (fs.existsSync(tempPath)) fs.rmSync(tempPath, { force: true });
  }
}

export function writeValidatedNativeFirebaseConfig({
  appRoot,
  spec,
  iosPlistContents,
  androidJsonContents,
}) {
  const written = [];
  if (typeof iosPlistContents === "string") {
    const field = (key) => iosFirebaseField(iosPlistContents, key);
    if (field("BUNDLE_ID") !== "com.hushh.app") {
      throw new Error(`Unexpected iOS bundle ID for ${spec.projectId}.`);
    }
    validateNativeFirebaseIdentity(
      {
        projectId: field("PROJECT_ID"),
        senderId: field("GCM_SENDER_ID"),
        nativeAppId: field("GOOGLE_APP_ID"),
      },
      { expectedProject: spec.projectId, expectedSender: spec.senderId },
    );
    if (!field("CLIENT_ID") || !field("REVERSED_CLIENT_ID")) {
      throw new Error(`Missing OAuth client fields in iOS plist for ${spec.projectId}.`);
    }
    const iosTarget = resolveFirebaseCachePath(appRoot, spec.projectId, "GoogleService-Info.plist");
    writeAtomicPrivate(iosTarget, iosPlistContents);
    written.push(iosTarget);

    if (spec.projectId === "hushh-pda-uat") {
      const uatAnalyticsTarget = path.join(
        appRoot,
        ".env.local.d",
        "ios",
        "uat-analytics",
        "GoogleService-Info.plist",
      );
      writeAtomicPrivate(uatAnalyticsTarget, iosPlistContents);
      written.push(uatAnalyticsTarget);
    }
  }

  if (typeof androidJsonContents === "string") {
    const parsed = JSON.parse(androidJsonContents);
    const client = (parsed.client || []).find(
      (item) => item.client_info?.android_client_info?.package_name === "com.hussh.app",
    );
    if (!client) {
      throw new Error(`Android config for ${spec.projectId} is missing package com.hussh.app.`);
    }
    validateNativeFirebaseIdentity(
      {
        projectId: parsed.project_info?.project_id,
        senderId: parsed.project_info?.project_number,
        nativeAppId: client.client_info?.mobilesdk_app_id,
      },
      { expectedProject: spec.projectId, expectedSender: spec.senderId },
    );
    const androidTarget = resolveFirebaseCachePath(appRoot, spec.projectId, "google-services.json");
    writeAtomicPrivate(androidTarget, androidJsonContents);
    written.push(androidTarget);
  }
  return written;
}

export async function hydrateLocalFirebaseConfigs({
  appRoot = resolveAppRoot(),
  projects = Object.keys(LOCAL_FIREBASE_PROJECTS),
  tokenProvider = printAdcAccessToken,
  fetcher = fetchFirebaseConfigFile,
} = {}) {
  const selectedSpecs = projects.map((projectId) => {
    const spec = LOCAL_FIREBASE_PROJECTS[projectId];
    if (!spec) {
      throw new Error(
        `Unsupported Firebase project '${projectId}'. Expected one of: ${Object.keys(LOCAL_FIREBASE_PROJECTS).join(", ")}.`,
      );
    }
    return spec;
  });

  const token = tokenProvider();
  const written = [];
  for (const spec of selectedSpecs) {
    const [iosPlistContents, androidJsonContents] = await Promise.all([
      fetcher({ token, projectId: spec.projectId, resourceType: "iosApps", appId: spec.iosAppId }),
      fetcher({
        token,
        projectId: spec.projectId,
        resourceType: "androidApps",
        appId: spec.androidAppId,
      }),
    ]);
    written.push(
      ...writeValidatedNativeFirebaseConfig({
        appRoot,
        spec,
        iosPlistContents,
        androidJsonContents,
      }),
    );
  }
  return { projects: selectedSpecs.map((spec) => spec.projectId), written };
}

function parseRequestedProjects(argv) {
  const requested = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--project" && argv[i + 1]) {
      requested.push(argv[i + 1].trim());
      i += 1;
    }
  }
  return requested.length > 0 ? requested : Object.keys(LOCAL_FIREBASE_PROJECTS);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const appRoot = resolveAppRoot();
    const result = await hydrateLocalFirebaseConfigs({
      appRoot,
      projects: parseRequestedProjects(process.argv.slice(2)),
    });
    console.log(
      `Hydrated local native Firebase configs for ${result.projects.join(", ")} (${result.written.length} files under .env.local.d/).`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
