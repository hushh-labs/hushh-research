#!/usr/bin/env node
/**
 * Motion token ratchet.
 *
 * Interactive motion takes its timing from `@hushh/morphy` (the spring tokens
 * in `packages/morphy/src/tokens/motion-springs.generated.css`, Tailwind's
 * default transition timing, which resolves to those tokens, and the physics
 * library). This gate refuses new hand-tuned timing outside the package:
 *
 *   raw-cubic-bezier      a literal `cubic-bezier(` curve
 *   tailwind-ease         a Tailwind `ease-*` class or arbitrary easing
 *   literal-duration      a literal transition duration: Tailwind
 *                         `duration-<n>` / `duration-[...]`, or a CSS / inline
 *                         style `transition(-duration)` with a number of ms/s
 *
 * Exempt: keyboard-synced motion (`--kb-*`, `keyboard`), indefinite loops
 * (`infinite`, spin, shimmer, pulse), reduced-motion branches
 * (`motion-reduce:`, `@media (prefers-reduced-motion ...)` blocks), and any
 * line ending in (or below a line with)
 *   motion-gate: allow <rule-id> -- <reason>
 *
 * Today's debt lives in `motion-token-allowlist.json` as { rule: { path:
 * count } }. A run fails when a file's count exceeds its entry (new or worse
 * debt) and when an entry exceeds the actual count (debt shrank: tighten the
 * allowlist), so the list can only shrink. `--write-allowlist` rewrites it
 * from the current tree. It also fails any import of a retired path
 * (`@/lib/morphy-ux/...`, `@/lib/motion/closed-form-spring`, `gesture-frame`,
 * `use-swipe-to-dismiss`) and names the `@hushh/morphy` import to use.
 * Runs from the web app root, like the other
 * verifiers, so a test can point it at a fixture tree.
 */
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(process.cwd());
const args = new Set(process.argv.slice(2));
const allowlistPath = path.join(root, "scripts/design/motion-token-allowlist.json");
const SCAN_DIRS = ["app", "components", "lib", "hooks", "packages"];
/** The package owns motion; everything under it is the source of truth. */
const OWNER_PREFIX = "packages/morphy/";
/** Agent One Ink & Gold standalone screens carry their own authored motion curves. */
const ONE_UI_PREFIX = "components/one-ui/";
const SKIP_DIRS = new Set(["node_modules", ".next", ".next-native-uat", "out", "public", "__tests__", "e2e"]);

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), out);
    } else if (/\.(tsx?|jsx?|css)$/.test(entry.name) && !/\.test\.[tj]sx?$/.test(entry.name)) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

const EXEMPT_LINE = /--kb-|keyboard|infinite|animate-spin|animate-pulse|shimmer|spin\b|pulse\b|motion-reduce:|prefers-reduced-motion/i;

const RULES = {
  "raw-cubic-bezier": (line) => (line.match(/cubic-bezier\(/g) ?? []).length,
  "tailwind-ease": (line) =>
    (line.match(/(?<![\w-])ease-(?:in-out|in|out|linear|\[[^\]\s]*\])(?![\w-])|\[transition-timing-function:[^\]\s]*\]/g) ?? []).length,
  "literal-duration": (line, isCss) => {
    if (isCss) return (line.match(/\btransition(?:-duration)?\s*:\s*[^;{}]*?(?<![\w.-])\d*\.?\d+m?s\b/g) ?? []).length;
    const tailwind = line.match(/(?<![\w-])duration-(?:\d+|\[[^\]\s]*\])(?![\w-])|\[transition-duration:[^\]\s]*\]/g) ?? [];
    const inline = line.match(/\btransition(?:Duration)?\s*:\s*["'`][^"'`]*?(?<![\w.-])\d*\.?\d+m?s\b/g) ?? [];
    return tailwind.length + inline.length;
  },
};

function suppressed(lines, index, ruleId) {
  const marker = new RegExp(`motion-gate:\\s*allow\\s+${ruleId}\\b`);
  return marker.test(lines[index] ?? "") || marker.test(lines[index - 1] ?? "");
}

function scanFile(file) {
  const rel = path.relative(root, file).split(path.sep).join("/");
  const counts = {};
  if (rel.startsWith(OWNER_PREFIX) || rel.startsWith(ONE_UI_PREFIX)) return { rel, counts };
  const source = fs.readFileSync(file, "utf8");
  const lines = source.split("\n");
  const isCss = file.endsWith(".css");
  let reducedDepth = -1;
  let depth = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (isCss) {
      if (reducedDepth < 0 && /@media[^{]*prefers-reduced-motion/.test(line)) reducedDepth = depth;
      const opens = (line.match(/\{/g) ?? []).length;
      const closes = (line.match(/\}/g) ?? []).length;
      const inReduced = reducedDepth >= 0;
      depth += opens - closes;
      if (inReduced && depth <= reducedDepth) {
        reducedDepth = -1;
        continue;
      }
      if (inReduced) continue;
    }
    if (EXEMPT_LINE.test(line)) continue;
    for (const [ruleId, count] of Object.entries(RULES)) {
      const n = count(line, isCss);
      if (n > 0 && !suppressed(lines, i, ruleId)) counts[ruleId] = (counts[ruleId] ?? 0) + n;
    }
  }
  return { rel, counts };
}

const actual = {};
for (const dir of SCAN_DIRS) {
  for (const file of walk(path.join(root, dir))) {
    const { rel, counts } = scanFile(file);
    for (const [ruleId, n] of Object.entries(counts)) {
      (actual[ruleId] ??= {})[rel] = n;
    }
  }
}
for (const ruleId of Object.keys(RULES)) {
  actual[ruleId] = Object.fromEntries(Object.entries(actual[ruleId] ?? {}).sort(([a], [b]) => a.localeCompare(b)));
}

if (args.has("--write-allowlist")) {
  fs.writeFileSync(allowlistPath, `${JSON.stringify({ schema_version: 1, rules: actual }, null, 2)}\n`);
  const total = Object.values(actual).reduce((sum, files) => sum + Object.values(files).reduce((a, b) => a + b, 0), 0);
  console.log(`motion-tokens: wrote allowlist (${total} occurrences).`);
  process.exit(0);
}

const allowlist = fs.existsSync(allowlistPath) ? JSON.parse(fs.readFileSync(allowlistPath, "utf8")).rules ?? {} : {};
const failures = [];
for (const ruleId of Object.keys(RULES)) {
  const allowed = allowlist[ruleId] ?? {};
  const found = actual[ruleId] ?? {};
  for (const [rel, n] of Object.entries(found)) {
    const limit = allowed[rel] ?? 0;
    if (n > limit) {
      failures.push(`${ruleId}: ${rel} has ${n} (allowlist ${limit}). Use the @hushh/morphy spring tokens (Tailwind's default transition timing, var(--morphy-spring-*)), or mark an exempt line with "motion-gate: allow ${ruleId} -- <reason>".`);
    }
  }
  for (const [rel, limit] of Object.entries(allowed)) {
    const n = found[rel] ?? 0;
    if (n < limit) failures.push(`${ruleId}: ${rel} dropped to ${n} (allowlist ${limit}). Tighten scripts/design/motion-token-allowlist.json (node ./scripts/design/verify-motion-tokens.mjs --write-allowlist).`);
  }
}
// Retired import paths: Morphy and its physics moved into @hushh/morphy with no
// re-export shims, so an old path (often from a branch cut before the move)
// must fail here with the new import named, not only as a tsc error.
const RETIRED_IMPORT =
  /["'`](?:@\/|(?:\.\.?\/)+)lib\/(morphy-ux(?:\/([\w./-]+))?|motion\/(closed-form-spring|gesture-frame|use-swipe-to-dismiss))["'`]/g;
const PACKAGE_SRC = path.join(root, "packages/morphy/src");
function newImportFor(morphyRest, motionName) {
  if (motionName) return `@hushh/morphy/physics/${motionName}`;
  if (!morphyRest) return "@hushh/morphy";
  for (const candidate of [morphyRest, `ui/${morphyRest}`, `tokens/${morphyRest}`]) {
    const base = path.join(PACKAGE_SRC, candidate);
    if (["", ".ts", ".tsx", ".css", ".mjs"].some((ext) => fs.existsSync(base + ext))) return `@hushh/morphy/${candidate}`;
  }
  return "@hushh/morphy/ui, @hushh/morphy/tokens or @hushh/morphy/physics";
}
const IMPORT_SKIP = new Set(["node_modules", ".next", ".next-native-uat", "out", "public", "morphy"]);
function walkImports(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!IMPORT_SKIP.has(entry.name)) walkImports(path.join(dir, entry.name), out);
    } else if (/\.(tsx?|jsx?|mjs|cjs)$/.test(entry.name)) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}
for (const dir of [...SCAN_DIRS, "__tests__", "e2e"]) {
  for (const file of walkImports(path.join(root, dir))) {
    const rel = path.relative(root, file).split(path.sep).join("/");
    const lines = fs.readFileSync(file, "utf8").split("\n");
    lines.forEach((line, i) => {
      if (!/\b(?:import|from|require|mock|importActual)\b/.test(line)) return;
      for (const match of line.matchAll(RETIRED_IMPORT)) {
        failures.push(`retired-import: ${rel}:${i + 1} imports ${match[0]}. Use ${newImportFor(match[2], match[3])} (Morphy lives in hushh-webapp/packages/morphy).`);
      }
    });
  }
}

if (failures.length) {
  console.error(`motion-tokens: ${failures.length} problem(s)\n${failures.map((f) => `  - ${f}`).join("\n")}`);
  process.exit(1);
}
const total = Object.values(actual).reduce((sum, files) => sum + Object.values(files).reduce((a, b) => a + b, 0), 0);
console.log(`motion-tokens: ok (${total} allowlisted occurrences, ratchet holds).`);
