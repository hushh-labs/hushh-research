#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hushh
/**
 * Ratcheted dead-file check for hushh-webapp/components and hushh-webapp/lib.
 *
 * Matches file names as words, so a name mentioned only in a comment or doc
 * counts as used. It can miss dead files; it does not trace imports.
 *
 * Flags any non-test, non-index, non-generated TypeScript file whose filename
 * stem appears in zero other files across hushh-webapp/, scripts/, or
 * consent-protocol/scripts/. Existing legacy candidates live in
 * dead-code-allowlist.json and may only shrink.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_WEB_ROOT = path.resolve(__dirname, "../..");
export const DEFAULT_ALLOWLIST_PATH = path.join(__dirname, "dead-code-allowlist.json");

const SKIP_DIRS = new Set([
  "node_modules",
  ".next",
  ".next-prod",
  ".next-native-uat",
  "out",
  "tmp",
  ".turbo",
  "coverage",
  "playwright-report",
  "test-results",
  "Pods",
  ".gradle",
  "build",
]);

const CORPUS_EXTS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".css",
  ".md",
  ".swift",
  ".kt",
  ".sh",
]);

const EXTRA_EXTS = new Set([".py", ".sh", ".mjs", ".js", ".json"]);

function walkFiles(dir, exts, results, skipFileNames = new Set()) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".next-")) continue;
      walkFiles(path.join(dir, entry.name), exts, results, skipFileNames);
      continue;
    }
    if (!entry.isFile()) continue;
    if (skipFileNames.has(entry.name)) continue;
    const ext = path.extname(entry.name);
    if (!exts.has(ext)) continue;
    const full = path.join(dir, entry.name);
    const stat = fs.statSync(full);
    if (stat.size >= 2_000_000) continue;
    results.push(full);
  }
}

function isCandidateSource(relPosix) {
  const parts = relPosix.split("/");
  if (parts.includes("__tests__") || parts.includes("generated")) return false;
  const base = path.posix.basename(relPosix);
  if (!base.endsWith(".ts") && !base.endsWith(".tsx")) return false;
  if (
    base.includes(".test.") ||
    base.includes(".spec.") ||
    base.endsWith(".d.ts") ||
    base.includes(".generated.")
  ) {
    return false;
  }
  const stem = base.replace(/\.tsx?$/, "");
  if (stem === "index") return false;
  return true;
}

export function findUnreferencedFiles(webRoot, extraDirs = []) {
  const corpusPaths = [];
  walkFiles(
    webRoot,
    CORPUS_EXTS,
    corpusPaths,
    // Allowlists name files as debt; being listed there is not a use.
    new Set([
      "package-lock.json",
      "tsconfig.tsbuildinfo",
      "dead-code-allowlist.json",
      "motion-token-allowlist.json",
    ])
  );
  for (const extraDir of extraDirs) {
    walkFiles(extraDir, EXTRA_EXTS, corpusPaths);
  }

  const tokenToFiles = new Map();
  const tokenRe = /[A-Za-z0-9_.-]+/g;
  for (const filePath of corpusPaths) {
    const content = fs.readFileSync(filePath, "utf8");
    const seen = new Set();
    for (const match of content.matchAll(tokenRe)) {
      const tok = match[0];
      if (!seen.has(tok)) {
        seen.add(tok);
        let set = tokenToFiles.get(tok);
        if (!set) {
          set = new Set();
          tokenToFiles.set(tok, set);
        }
        set.add(filePath);
      }
      if (tok.includes(".")) {
        const base = tok.split(".")[0];
        if (base && !seen.has(base)) {
          seen.add(base);
          let set = tokenToFiles.get(base);
          if (!set) {
            set = new Set();
            tokenToFiles.set(base, set);
          }
          set.add(filePath);
        }
      }
    }
  }

  const candidates = [];
  for (const sub of ["components", "lib"]) {
    const subRoot = path.join(webRoot, sub);
    const files = [];
    walkFiles(subRoot, new Set([".ts", ".tsx"]), files);
    for (const filePath of files) {
      const relPosix = path.relative(webRoot, filePath).split(path.sep).join("/");
      if (!isCandidateSource(relPosix)) continue;
      candidates.push({ filePath, relPosix, stem: path.posix.basename(relPosix).replace(/\.tsx?$/, "") });
    }
  }

  const unreferenced = [];
  for (const candidate of candidates) {
    const hits = tokenToFiles.get(candidate.stem);
    const referenced = hits ? (hits.size > 1 || (hits.size === 1 && !hits.has(candidate.filePath))) : false;
    if (!referenced) {
      unreferenced.push(candidate.relPosix);
    }
  }

  return unreferenced.sort();
}

export function evaluateDeadCode({
  webRoot = DEFAULT_WEB_ROOT,
  allowlistPath = DEFAULT_ALLOWLIST_PATH,
  extraDirs = null,
} = {}) {
  const repoRoot = path.resolve(webRoot, "..");
  const resolvedExtra =
    extraDirs ?? [path.join(repoRoot, "scripts"), path.join(repoRoot, "consent-protocol/scripts")];
  const allowlistRaw = fs.existsSync(allowlistPath)
    ? JSON.parse(fs.readFileSync(allowlistPath, "utf8"))
    : { files: [] };
  const allowlisted = new Set(allowlistRaw.files ?? []);
  const observed = findUnreferencedFiles(webRoot, resolvedExtra);
  const observedSet = new Set(observed);

  const newDeadFiles = observed.filter((f) => !allowlisted.has(f));
  const staleAllowlist = [...allowlisted].filter((f) => !observedSet.has(f)).sort();

  return { observed, newDeadFiles, staleAllowlist, allowlistCount: allowlisted.size };
}

function main() {
  const args = new Set(process.argv.slice(2));
  const result = evaluateDeadCode();

  if (args.has("--write-allowlist")) {
    const payload = {
      _note:
        "Shrinking ratchet of unreferenced hushh-webapp files pending owner confirmation (#10879). Never add entries; remove entries as files are deleted or wired.",
      files: result.observed,
    };
    fs.writeFileSync(DEFAULT_ALLOWLIST_PATH, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    console.log(`Wrote ${result.observed.length} baseline entries to dead-code-allowlist.json.`);
    return;
  }

  let failed = false;
  if (result.newDeadFiles.length > 0) {
    failed = true;
    console.error("Unreferenced web source files detected (new dead code):");
    for (const file of result.newDeadFiles) {
      console.error(`  - ${file}`);
    }
    console.error(
      "Fix: Wire the module to an active caller/route or delete it."
    );
  }

  if (result.staleAllowlist.length > 0) {
    failed = true;
    console.error(
      "Stale entries in scripts/architecture/dead-code-allowlist.json (remove them to tighten the ratchet):"
    );
    for (const file of result.staleAllowlist) {
      console.error(`  - ${file}`);
    }
  }

  if (failed) {
    process.exitCode = 1;
    return;
  }

  console.log(
    `Dead-code check passed (0 new unreferenced files; ${result.allowlistCount} allowlisted legacy file(s)).`
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
