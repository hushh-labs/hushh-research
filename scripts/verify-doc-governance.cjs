#!/usr/bin/env node

const fs = require("node:fs");
const path = require("node:path");

const repoRoot = path.resolve(__dirname, "..");
const ignoreParts = new Set([
  "node_modules",
  ".next",
  "DerivedData",
  ".pytest_cache",
  ".git",
  ".venv",
  "dist",
  "build",
]);

const rootDocs = [
  "README.md",
  "getting_started.md",
  "contributing.md",
  "TESTING.md",
  "SECURITY.md",
  "code_of_conduct.md",
];

const requiredIndexes = [
  "docs/README.md",
  "docs/development/README.md",
  "docs/product/README.md",
  "docs/roadmap/README.md",
  "docs/architecture/README.md",
  "docs/architecture/identity/README.md",
  "docs/architecture/finance/README.md",
  "docs/development/mobile/README.md",
  "docs/operations/README.md",
  "docs/development/quality/README.md",
  "docs/development/streaming/README.md",
  "docs/product/principles/README.md",
  "consent-protocol/docs/README.md",
  "hushh-webapp/docs/README.md",
];

const tierADocs = [
  "README.md",
  "docs/README.md",
  "docs/development/guides/README.md",
  "docs/architecture/system.md",
  "docs/architecture/README.md",
  "docs/architecture/identity/README.md",
  "docs/architecture/finance/README.md",
  "docs/development/mobile/README.md",
  "docs/operations/README.md",
  "docs/development/documentation.md",
  "docs/development/quality/README.md",
  "docs/product/principles/README.md",
  "docs/development/repository-map.md",
  "consent-protocol/docs/README.md",
  "hushh-webapp/docs/README.md",
];

const failures = [];

for (const retired of ["hussh-mega-map.gen.py", "hussh-mega-map-v2.gen.py",
  "hussh-mega-map.dark.svg", "hussh-mega-map.light.svg", "hussh-mega-map.dark.public.svg", "hussh-mega-map.light.public.svg"]) {
  if (fs.existsSync(path.join(repoRoot, retired))) failures.push(`retired static documentation generator: ${retired}`);
}

// The central tree has one navigation model; generated/shared assets are separate.
for (const entry of fs.readdirSync(path.join(repoRoot, "docs"), { withFileTypes: true })) {
  if (entry.isDirectory() && !["product", "architecture", "development", "operations", "roadmap", "assets"].includes(entry.name)) {
    failures.push(`documentation outside canonical homes: docs/${entry.name}`);
  }
}


function read(rel) {
  return fs.readFileSync(path.join(repoRoot, rel), "utf8");
}

function countLines(source) {
  return source.split("\n").length;
}

for (const rel of requiredIndexes) {
  if (!fs.existsSync(path.join(repoRoot, rel))) {
    failures.push(`missing required docs index: ${rel}`);
  }
}

for (const rel of tierADocs) {
  if (!fs.existsSync(path.join(repoRoot, rel))) continue;
  const src = read(rel);
  if (!src.includes("## Visual Map") && !src.includes("## Visual Context")) {
    failures.push(`tier-a doc missing visual section: ${rel}`);
  }
}

const rootGettingStarted = read("getting_started.md");
if (!rootGettingStarted.includes("docs/development/guides/getting-started.md")) {
  failures.push("getting_started.md must point to docs/development/guides/getting-started.md");
}


const rootTesting = read("TESTING.md");
if (!rootTesting.includes("docs/operations/releases/ci.md")) {
  failures.push("TESTING.md must point to docs/operations/releases/ci.md");
}


const rootContributing = read("contributing.md");
if (!rootContributing.includes("docs/development/guides/getting-started.md")) {
  failures.push("contributing.md must point to docs/development/guides/getting-started.md");
}


const consentDocsReadme = read("consent-protocol/docs/README.md");
for (const forbidden of ["## Quick Start", "## Deployment", "## Linting and Testing"]) {
  if (consentDocsReadme.includes(forbidden)) {
    failures.push(`consent-protocol/docs/README.md should stay an index, not contain section: ${forbidden}`);
  }
}

const docsReadme = read("docs/README.md");
if (!docsReadme.includes("documentation.md")) {
  failures.push("docs/README.md must link documentation.md");
}
if (!docsReadme.includes("brand-and-compatibility-contract.md")) {
  failures.push("docs/README.md must link brand-and-compatibility-contract.md");
}

// Wave 1 progressive guardrails: root machine index, brand hero assets, and clean typography.
const llmsPath = path.join(repoRoot, "llms.txt");
if (!fs.existsSync(llmsPath)) {
  failures.push("missing root machine discovery index: llms.txt");
} else {
  const llmsSource = read("llms.txt");
  for (const match of llmsSource.matchAll(/\[[^\]\n]+\]\(([^)\s]+)\)/g)) {
    const rawTarget = match[1].split("#")[0];
    if (/^https?:\/\//.test(rawTarget) || !rawTarget) continue;
    if (!fs.existsSync(path.join(repoRoot, rawTarget))) {
      failures.push(`llms.txt links missing target: ${rawTarget}`);
    }
  }
}

for (const heroDoc of ["README.md", "docs/README.md"]) {
  const src = read(heroDoc);
  const baseDir = path.dirname(path.join(repoRoot, heroDoc));
  for (const match of src.matchAll(/(?:srcset|src)="([^"]+\.(?:svg|png|webp))"/g)) {
    const asset = match[1];
    if (!fs.existsSync(path.resolve(baseDir, asset))) {
      failures.push(`${heroDoc} references missing brand asset: ${asset}`);
    }
  }
}

for (const dashFreeDoc of ["README.md", "AGENTS.md", "docs/README.md", "docs/development/documentation.md", "llms.txt"]) {
  if (!fs.existsSync(path.join(repoRoot, dashFreeDoc))) continue;
  const src = read(dashFreeDoc);
  if (/[\u2013\u2014]/.test(src)) {
    failures.push(`${dashFreeDoc} contains forbidden em or en dash punctuation`);
  }
}

function walkMarkdown(relStart) {
  const start = path.join(repoRoot, relStart);
  const out = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ignoreParts.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        out.push(path.relative(repoRoot, full).replace(/\\/g, "/"));
      }
    }
  }
  walk(start);
  return out;
}

const maintained = [
  ...rootDocs,
  ...walkMarkdown("docs"),
  ...walkMarkdown("consent-protocol/docs"),
  ...walkMarkdown("hushh-webapp/docs"),
];

for (const rel of maintained) {
  if (rel.includes("DerivedData") || rel.includes(".pytest_cache")) {
    failures.push(`generated/vendor markdown leaked into maintained docs set: ${rel}`);
  }
}

if (failures.length > 0) {
  console.error("ERROR: docs governance check failed");
  for (const failure of failures) {
    console.error(`- ${failure}`);
  }
  process.exit(1);
}

console.log("OK: docs governance check passed");
