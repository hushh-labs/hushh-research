// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { oneSite } from "./site.mjs";

export const release = process.env.ONE_RELEASE === "1";
export const version = JSON.parse(
  readFileSync(new URL("../../../config/release-version.json", import.meta.url), "utf8"),
).version;

export function updateKey() {
  if (!release) return "";
  if (oneSite() !== "https://one.hussh.ai") throw new Error("Use One's production site for releases.");
  const pem = readFileSync(process.env.ONE_UPDATE_PUBLIC_KEY, "utf8");
  if (!pem.startsWith("-----BEGIN PUBLIC KEY-----") || createPublicKey(pem).asymmetricKeyType !== "ed25519")
    throw new Error("An Ed25519 update public key is required.");
  return createPublicKey(pem).export({ type: "spki", format: "pem" });
}

/** Each system's signing settings. They are secrets of the build, so a missing one is only named. */
export const SIGNING = {
  darwin: ["CSC_LINK", "CSC_KEY_PASSWORD", "APPLE_API_KEY", "APPLE_API_KEY_ID", "APPLE_API_ISSUER"],
  win32: [
    "AZURE_TENANT_ID",
    "AZURE_CLIENT_ID",
    "AZURE_CLIENT_SECRET",
    "ONE_WINDOWS_SIGNING_ENDPOINT",
    "ONE_WINDOWS_SIGNING_ACCOUNT",
    "ONE_WINDOWS_SIGNING_PROFILE",
    "ONE_WINDOWS_PUBLISHER",
  ],
};

/** A public app that isn't signed would be blocked, or could not check its own updates. */
export function requireSigning(platform = process.platform, env = process.env) {
  const missing = (SIGNING[platform] ?? []).filter((name) => !env[name]);
  if (missing.length) throw new Error(`A release must be signed. Missing: ${missing.join(", ")}.`);
}

/** Azure's signing service, which keeps the key itself. It reads the AZURE_ values on its own. */
export const windowsSigning = (env = process.env) => ({
  endpoint: env.ONE_WINDOWS_SIGNING_ENDPOINT,
  codeSigningAccountName: env.ONE_WINDOWS_SIGNING_ACCOUNT,
  certificateProfileName: env.ONE_WINDOWS_SIGNING_PROFILE,
  // Also written into the app, which then only installs an update from this publisher.
  publisherName: env.ONE_WINDOWS_PUBLISHER,
});
