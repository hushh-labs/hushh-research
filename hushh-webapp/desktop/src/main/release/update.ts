// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { createPublicKey, verify, createHash } from "node:crypto";
import { open, readFile, rename, rm, writeFile } from "node:fs/promises";

const extensions = { darwin: "dmg", win32: "exe", linux: "deb" } as const;

export function installer(version: string, platform: string, arch: string) {
  numberOf(version);
  if (!Object.hasOwn(extensions, platform) || !["x64", "arm64"].includes(arch))
    throw new Error("Unsupported system");
  if (platform === "linux" && arch === "x64") arch = "amd64";
  return `one-${version}-${platform}-${arch}.${extensions[platform as keyof typeof extensions]}`;
}

function numberOf(version: string) {
  if (typeof version !== "string" || !/^[1-9]\d\.([1-9]|1[0-2])\.[1-9]\d{0,3}$/.test(version))
    throw new Error("Invalid release version");
  const [year, month, release] = version.split(".").map(Number);
  return year * 1_000_000 + month * 10_000 + release;
}

interface Release {
  version: string;
  minimum: string;
  file: string;
  bytes: number;
  sha256: string;
  expires: number;
}

/** Only parse bytes authenticated by the key in the installed app. */
export function verifyRelease(
  envelope: string,
  publicKey: string,
  current: string,
  highest: string,
  platform: string,
  arch: string,
): Release {
  const { payload, signature } = JSON.parse(envelope);
  const key = createPublicKey(publicKey);
  if (key.asymmetricKeyType !== "ed25519" || typeof payload !== "string" ||
      !verify(null, Buffer.from(payload), key, Buffer.from(signature, "base64")))
    throw new Error("Invalid update signature");
  const release: Release = JSON.parse(payload);
  const { version, minimum, file, bytes, sha256, expires } = release;
  if (numberOf(version) < Math.max(numberOf(current), numberOf(highest), numberOf(minimum)))
    throw new Error("Update below minimum version");
  if (file !== installer(version, platform, arch) ||
      !Number.isSafeInteger(expires) || expires <= Date.now() ||
      !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > 1024 ** 3 ||
      typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256))
    throw new Error("Invalid update");
  return release;
}

/** Record even declined offers. An older, still signed feed cannot lower this floor. */
export async function checkRelease(
  envelope: string, publicKey: string, current: string, floor: string,
) {
  const highest = await readFile(floor, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return current;
    throw error;
  });
  const release = verifyRelease(envelope, publicKey, current, highest, process.platform, process.arch);
  await writeFile(floor + ".tmp", release.version, { mode: 0o600, flush: true });
  await rename(floor + ".tmp", floor);
  return release.version === current ? null : release;
}

export async function* bounded(response: Response, limit: number) {
  if (response.status !== 200 || !response.body) throw new Error("Update unavailable");
  let received = 0;
  for await (const chunk of response.body as import("node:stream/web").ReadableStream<Uint8Array>) {
    received += chunk.length;
    if (received > limit) throw new Error("Update too large");
    yield chunk;
  }
}

/** Caller supplies an empty private directory. Never expose an unchecked installer. */
export async function saveInstaller(response: Response, release: Release, file: string) {
  const part = file + ".part";
  const hash = createHash("sha256");
  let size = 0;
  const handle = await open(part, "wx", 0o600);
  try {
    try {
      for await (const chunk of bounded(response, release.bytes)) {
        size += chunk.length;
        hash.update(chunk);
        await handle.writeFile(chunk);
      }
    } finally {
      await handle.close();
    }
    if (size !== release.bytes || hash.digest("hex") !== release.sha256 || release.expires <= Date.now())
      throw new Error("Installer failed verification");
    await rename(part, file);
  } finally {
    await rm(part, { force: true });
  }
}
