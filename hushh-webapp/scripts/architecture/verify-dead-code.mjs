#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hushh
/**
 * Fails on a components/ or lib/ file whose name appears in no other file.
 *
 * It matches names as words and does not trace imports, so it can miss dead
 * files. Known ones live in dead-code-allowlist.json, which may only shrink.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const WEB_ROOT = path.resolve(import.meta.dirname, "../..");
const SKIPPED_DIR =
  /^(node_modules|\.next(-.*)?|out|tmp|\.turbo|coverage|playwright-report|test-results|Pods|\.gradle|build)$/;
// Allowlists name files as debt; being listed there is not a use.
const NOT_A_USE = /^(package-lock|dead-code-allowlist|motion-token-allowlist)\.json$/;
const CANDIDATE = /^(components|lib)\/.*\.tsx?$/;
const EXEMPT =
  /\/(__tests__|generated)\/|\.(test|spec|generated)\.[^/]*$|\.d\.ts$|\/index\.tsx?$/;

function* listFiles(dir, extensions) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIR.test(entry.name)) yield* listFiles(file, extensions);
    } else if (entry.isFile() && extensions.test(entry.name) && !NOT_A_USE.test(entry.name)) {
      if (fs.statSync(file).size < 2_000_000) yield file;
    }
  }
}

export function evaluateDeadCode({
  webRoot = WEB_ROOT,
  allowlistPath = path.join(import.meta.dirname, "dead-code-allowlist.json"),
  extraDirs = ["../scripts", "../consent-protocol/scripts"].map((dir) => path.join(webRoot, dir)),
} = {}) {
  const webFiles = [...listFiles(webRoot, /\.([cm]?js|jsx|tsx?|json|css|md|swift|kt|sh)$/)];
  const extraFiles = extraDirs.flatMap((dir) => [...listFiles(dir, /\.(py|sh|m?js|json)$/)]);

  const filesByWord = new Map();
  for (const file of [...webFiles, ...extraFiles]) {
    for (const [word] of fs.readFileSync(file, "utf8").matchAll(/[\w.-]+/g)) {
      for (const name of [word, word.split(".")[0]]) {
        if (!filesByWord.has(name)) filesByWord.set(name, new Set());
        filesByWord.get(name).add(file);
      }
    }
  }

  const dead = webFiles
    .map((file) => path.relative(webRoot, file))
    .filter((file) => CANDIDATE.test(file) && !EXEMPT.test(file))
    .filter((file) => {
      const users = new Set(filesByWord.get(path.parse(file).name));
      users.delete(path.join(webRoot, file));
      return users.size === 0;
    })
    .sort();
  const allowlist = JSON.parse(fs.readFileSync(allowlistPath, "utf8")).files;
  return {
    newDeadFiles: dead.filter((file) => !allowlist.includes(file)),
    staleAllowlist: allowlist.filter((file) => !dead.includes(file)).sort(),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { newDeadFiles, staleAllowlist } = evaluateDeadCode();
  for (const file of newDeadFiles) {
    console.error(`Unreferenced web source file: ${file}. Wire it to a caller or delete it.`);
  }
  for (const file of staleAllowlist) {
    console.error(`Stale entry in dead-code-allowlist.json: ${file}. Remove it.`);
  }
  if (newDeadFiles.length + staleAllowlist.length > 0) process.exitCode = 1;
  else console.log("Dead-code check passed.");
}
