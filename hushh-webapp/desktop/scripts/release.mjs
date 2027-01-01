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
