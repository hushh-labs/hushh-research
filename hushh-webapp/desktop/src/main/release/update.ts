// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { createPublicKey, verify, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { open, readFile, rename, rm, writeFile } from "node:fs/promises";
import type { UpdateInfo } from "electron-updater";

/** What an installed app fetches. A Mac updates from a zip, and the dmg is for the first install. */
const extensions = { darwin: "zip", win32: "exe", linux: "deb" } as const;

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

export interface Release {
  version: string;
  minimum: string;
  file: string;
  bytes: number;
  /** In base64, because electron-updater checks exactly this. */
  sha512: string;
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
  const { version, minimum, file, bytes, sha512, expires } = release;
  if (numberOf(version) < Math.max(numberOf(current), numberOf(highest), numberOf(minimum)))
    throw new Error("Update below minimum version");
  if (file !== installer(version, platform, arch) ||
      !Number.isSafeInteger(expires) || expires <= Date.now() ||
      !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > 1024 ** 3 ||
      typeof sha512 !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(sha512))
    throw new Error("Invalid update");
  return release;
}

/**
 * Checks a feed and remembers its version, so an older feed that is still signed can't lower this
 * floor. The floor is kept twice: one damaged copy changes nothing. Without both, the installed
 * version is the floor again, which still never allows a version older than that.
 */
export async function checkRelease(
  envelope: string, publicKey: string, current: string, floor: string,
) {
  const copies = [floor, floor + "-copy"];
  const seen = (await Promise.all(copies.map(readVersion))).filter((version) => version !== null);
  const highest = seen.reduce((a, b) => (numberOf(a) > numberOf(b) ? a : b), current);
  const release = verifyRelease(envelope, publicKey, current, highest, process.platform, process.arch);
  for (const copy of copies) {
    await writeFile(copy + ".tmp", release.version, { mode: 0o600, flush: true });
    await rename(copy + ".tmp", copy);
  }
  return release;
}

async function readVersion(file: string) {
  try {
    const version = await readFile(file, "utf8");
    numberOf(version);
    return version;
  } catch {
    await rm(file, { recursive: true, force: true });
    return null;
  }
}

/** Right before it runs: the file has waited since its download, in a folder other programs can write to. */
export function unchanged(file: string, { bytes, sha512, expires }: Release) {
  try {
    const content = readFileSync(file);
    return content.length === bytes && expires > Date.now() &&
      createHash("sha512").update(content).digest("base64") === sha512;
  } catch {
    return false;
  }
}

/**
 * Makes our signed feed the only thing electron-updater knows about an update. It asks for no yml:
 * the version, the file's name and the SHA-512 it checks all come from `read`, which has verified
 * the signature. Block maps only say which parts to fetch, and the finished file must match the hash.
 */
export function signedProvider(site: string, read: () => Promise<Release>) {
  return class {
    readonly isUseMultipleRangeRequest = false;
    /** Ours alone, so electron-updater's "x-user-staging-id" is never sent. */
    readonly fileExtraDownloadHeaders = { accept: "*/*" };
    setRequestHeaders() {}

    async getLatestVersion(): Promise<UpdateInfo> {
      const { version, file, bytes, sha512 } = await read();
      const files = [{ url: file, size: bytes, sha512 }];
      return { version, files, path: file, sha512, releaseDate: "" };
    }

    resolveFiles({ files }: UpdateInfo) {
      return files.map((info) => ({ url: new URL(info.url, site), info }));
    }

    getBlockMapFiles(url: URL, oldVersion: string, newVersion: string) {
      return [url.href.replaceAll(newVersion, oldVersion), url.href].map((file) => new URL(`${file}.blockmap`));
    }
  };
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

/** For Linux, in an empty private directory. Never expose an unchecked installer. */
export async function saveInstaller(response: Response, release: Release, file: string) {
  const part = file + ".part";
  const hash = createHash("sha512");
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
    if (size !== release.bytes || hash.digest("base64") !== release.sha512 || release.expires <= Date.now())
      throw new Error("Installer failed verification");
    await rename(part, file);
  } finally {
    await rm(part, { force: true });
  }
}
