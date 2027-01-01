// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** Prepare bytes for the offline signer, then verify its detached signature before publication. */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { installer, verifyRelease } from "../src/main/release/update.ts";
import { release, updateKey, version } from "./release.mjs";

if (!release) throw new Error("Only release builds have an update feed.");
const key = updateKey();
const file = installer(version, process.platform, process.arch);
const prefix = `dist/${process.platform}-${process.arch}`;
const hash = createHash("sha512");
let bytes = 0;
for await (const chunk of createReadStream("dist/" + file)) {
  hash.update(chunk);
  bytes += chunk.length;
}
const sha512 = hash.digest("base64");
const payloadFile = prefix + ".payload";
const signatureFile = process.argv[2];
if (!signatureFile) {
  const expires = Date.now() + 30 * 86400000;
  const payload = JSON.stringify({ version, minimum: version, file, bytes, sha512, expires });
  await writeFile(payloadFile, payload);
} else {
  const payload = await readFile(payloadFile, "utf8");
  const signature = (await readFile(signatureFile)).toString("base64");
  const feed = JSON.stringify({ payload, signature });
  const checked = verifyRelease(feed, key, version, version, process.platform, process.arch);
  if (checked.file !== file || checked.sha512 !== sha512 || checked.bytes !== bytes)
    throw new Error("The installer changed after signing.");
  await writeFile(prefix + ".json", feed);
}
