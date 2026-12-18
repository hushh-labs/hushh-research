#!/usr/bin/env node

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execSync } = require("node:child_process");

const repoRoot = path.resolve(__dirname, "..");
const homeDir = os.homedir().replace(/\\/g, "/");
const escapedHomeDir = homeDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const LOCAL_ABSOLUTE_PATH_PATTERN = new RegExp(
  [
    String.raw`\b[A-Za-z]:[\\/][^\s)'"<>]+`,
    String.raw`(^|[\s('"` + "`" + String.raw`])/(?:home|Users|var|tmp|private|Volumes)/[^\s)'"<>]+`,
    ...(escapedHomeDir ? [`${escapedHomeDir}[^\\s)'"<>]*`] : []),
  ].join("|"),
  "g",
);

const LEGACY_ROUTE_TOKENS = [
  "/agent-nav",
  "/dashboard/kai",
  "/dashboard/domain",
  "/dashboard/agent-nav",
  "/onboarding/preferences",
];

const UNRESOLVED_MARKERS = [
  /\bTODO\b/,
  /\bTBD\b/,
  /\bPLACEHOLDER\b/,
  /PENDING LEGAL FINALIZATION/,
];

const SPECULATIVE_PATTERNS = [
  /\bPlanned\b/i,
  /Future Implementation/i,
];

const OPERATIONAL_DOC_TARGETS = [
  "docs/architecture",
  "docs/development",
  "docs/operations",
  "docs/product",
  "docs/development/repository-map.md",
  "consent-protocol/docs/reference",
  "hushh-webapp/docs",
];

const FIRST_PARTY_DOC_TARGETS = [
  "README.md",
  "getting_started.md",
  "TESTING.md",
  "contributing.md",
  "docs",
  "consent-protocol/docs",
  "hushh-webapp/docs",
];

const DOC_EXCLUDES = [
  "docs/audits/",
  "docs/archives/",
];

const GENERATED_ARTIFACT_DIRS = [
  "hushh-webapp/ios/App/DerivedData",
  "hushh-webapp/ios/build/SourcePackages",
  "hushh-webapp/contracts/ui-review",
  "hushh-webapp/native-*-parity-report.json",
  "hushh-webapp/native-*-ui-interaction-report.json",
  "artifacts",
  "consent-protocol/artifacts",
  "docs/reference/mobile/perf/baseline-*.json",
  "docs/reference/architecture/paid-answer-provider-review-*.json",
];

const REQUIRED_CANONICAL_ROUTES = {
  HOME: "/",
  LOGIN: "/login",
  LOGOUT: "/logout",
  PROFILE: "/one/profile",
  CONSENTS: "/one/consent",
  MARKETPLACE: "/marketplace",
  MARKETPLACE_RIA_PROFILE: "/marketplace/ria",
  RIA_HOME: "/ria",
  RIA_ONBOARDING: "/ria/onboarding",
  RIA_CLIENTS: "/ria/clients",
  RIA_REQUESTS: "/ria/requests",
  RIA_SETTINGS: "/ria/settings",
  KAI_HOME: "/one/finance?tab=market",
  ONE_SETUP: "/one/setup",
  ONE_SETUP_FINANCE: "/one/setup/finance",
  ONE_SETUP_KAI: "/one/setup/kai",
  KAI_SETUP: "/one/setup/finance",
  KAI_IMPORT: "/one/finance/import",
  KAI_DASHBOARD: "/one/finance?tab=portfolio",
  KAI_ANALYSIS: "/one/finance?tab=analysis",
  KAI_OPTIMIZE_COMPAT: "/one/kai/optimize",
};

const REQUIRED_OPERATIONAL_MARKERS = [
  {
    file: "docs/development/contracts/api-contracts.md",
    patterns: [
      "/api/kai/market/insights/{user_id}",
      "layout_version",
      "meta.symbol_quality",
      "meta.filtered_symbols",
      "short_recommendation",
      "analysis_degraded",
      "degraded_agents",
    ],
  },
  {
    file: "docs/development/streaming/streaming-contract.md",
    patterns: [
      "\"event\": \"decision\"",
      "short_recommendation",
      "analysis_degraded",
      "degraded_agents",
      "analysis_mode",
    ],
  },
];

const REMOVED_SCRIPT_REFERENCES = [
  "npm run check-lint",
  "npm run ci:simulate",
  "npm run verify:vault-schema",
  "npm run sync:mobile-firebase:b64",
  "npm run verify:shadcn-parity",
  "npm run cap:android:dev:run",
  "npm run cap:ios:dev:run",
];

const REMOVED_FILE_REFERENCES = [
  "scripts/test-ci-simulation.sh",
  "scripts/ci-simulate.sh",
];

const STALE_DOC_REFERENCE_PATTERNS = [
  "docs/architecture/ci.md",
  "docs/architecture/route_contracts.md",
  "docs/architecture.md",
  "docs/architecture/consent_protocol.md",
  "docs/architecture/database_service_layer.md",
  "docs/architecture/developer_api.md",
  "docs/development/guides/mobile_development.md",
  "docs/technical/",
  "docs/business/",
];

const REQUIRED_DOMAIN_INDEXES = [
  "docs/development/guides/README.md",
  "docs/architecture/README.md",
  "docs/development/quality/README.md",
  "docs/architecture/finance/README.md",
  "docs/development/mobile/README.md",
  "docs/operations/README.md",
  "docs/development/streaming/README.md",
];

const REQUIRED_SOURCE_TREE_INDEXES = [
  "hushh-webapp/components/app-ui/README.md",
  "hushh-webapp/components/consent/README.md",
  "hushh-webapp/components/kai/README.md",
  "hushh-webapp/components/ria/README.md",
  "hushh-webapp/lib/services/README.md",
];

const REQUIRED_ROOT_DOC_LINKS = [
  "product/README.md",
  "architecture/README.md",
  "development/README.md",
  "operations/README.md",
  "roadmap/README.md",
];

const VISUAL_DOC_TARGETS = [
  "docs",
  "consent-protocol/README.md",
  "consent-protocol/docs",
  "hushh-webapp/README.md",
  "hushh-webapp/docs",
];

const PUBLIC_DOC_CONTRACT_TARGETS = [
  "README.md",
  "getting_started.md",
  "contributing.md",
  "docs/README.md",
  "docs/development/guides/README.md",
  "docs/development/guides/mobile.md",
  "docs/development/guides/new-feature.md",
  "docs/development/guides/getting-started.md",
  "docs/operations/environments.md",
  "docs/product/principles/README.md",
  "docs/architecture/system.md",
  "docs/operations/configuration/cli.md",
  "docs/operations/releases/branch-governance.md",
];

const FORBIDDEN_PUBLIC_DOC_PATTERNS = [
  { pattern: /🤫/g, message: "emoji-led secrecy branding is not allowed in canonical public docs" },
  { pattern: /\bmake setup\b/g, message: "make setup is not part of the public contributor contract" },
  { pattern: /\bmake verify-setup\b/g, message: "make verify-setup is not part of the public contributor contract" },
  { pattern: /\bmake local\b/g, message: "make local is not part of the public contributor contract" },
  { pattern: /\bmake local-web\b/g, message: "make local-web is not part of the public contributor contract" },
  { pattern: /\bmake local-backend\b/g, message: "make local-backend is not part of the public contributor contract" },
  { pattern: /\bnpm run bootstrap\b/g, message: "root npm bootstrap is not part of the public contributor contract" },
  { pattern: /\bnpm run doctor\b/g, message: "root npm doctor is not part of the public contributor contract" },
  { pattern: /\bnpm run web\b/g, message: "root npm web is not part of the public contributor contract" },
  { pattern: /\bnpm run backend\b/g, message: "root npm backend is not part of the public contributor contract" },
  { pattern: /\bnpm run native:ios\b/g, message: "root npm native:ios is not part of the public contributor contract" },
  { pattern: /\bnpm run native:android\b/g, message: "root npm native:android is not part of the public contributor contract" },
  { pattern: /\.\/bin\/hushh codex maintenance\b/g, message: "codex maintenance is retired and must not appear in canonical public docs" },
  { pattern: LOCAL_ABSOLUTE_PATH_PATTERN, message: "personal absolute paths are not allowed in canonical public docs" },
];

const REQUIRED_DENSITY_MARKERS = [
  {
    file: "docs/development/quality/app-surface-design-system.md",
    patterns: [
      "default to `compact` density",
      "direct page-number navigation",
      "single-page list views must not render pagination chrome",
    ],
  },
  {
    file: "docs/development/quality/profile-settings-design-system.md",
    patterns: [
      "inherit the app-wide compact density contract by default",
      "shared compact density variables",
    ],
  },
];

const VISUAL_TIER_A_EXTRA = new Set([
  "docs/development/repository-map.md",
  "docs/development/documentation.md",
  "docs/operations/observability/observability-architecture-map.md",
  "docs/architecture/system.md",
  "docs/development/contracts/api-contracts.md",
  "docs/development/contracts/cache-coherence.md",
  "docs/development/contracts/route-contracts.md",
  "docs/architecture/identity/architecture.md",
  "docs/architecture/identity/runtime-surface.md",
  "docs/architecture/identity/consent-scope-catalog.md",
  "docs/architecture/finance/kai-interconnection-map.md",
  "docs/architecture/finance/kai-brokerage-connectivity-architecture.md",
  "docs/development/guides/mobile.md",
  "docs/development/mobile/capacitor-parity-audit.md",
  "docs/operations/releases/ci.md",
  "docs/operations/releases/branch-governance.md",
  "hushh-webapp/README.md",
  "consent-protocol/README.md",
]);

function fail(message) {
  console.error(`ERROR: ${message}`);
  process.exitCode = 1;
}

function ok(message) {
  console.log(`OK: ${message}`);
}

function exists(repoRelativePath) {
  return fs.existsSync(path.join(repoRoot, repoRelativePath));
}

function read(repoRelativePath) {
  return fs.readFileSync(path.join(repoRoot, repoRelativePath), "utf8");
}

function normalize(p) {
  return p.replace(/\\/g, "/");
}

function shouldExcludeDoc(repoRelativePath) {
  const normalized = normalize(repoRelativePath);
  return DOC_EXCLUDES.some((prefix) => normalized.startsWith(prefix));
}

function listMarkdownFromTarget(target) {
  const full = path.join(repoRoot, target);
  if (!fs.existsSync(full)) return [];

  const stat = fs.statSync(full);
  if (stat.isFile()) {
    return target.endsWith(".md") && !shouldExcludeDoc(target) ? [target] : [];
  }

  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const child = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(child);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const rel = normalize(path.relative(repoRoot, child));
      if (!shouldExcludeDoc(rel)) out.push(rel);
    }
  };

  walk(full);
  return out;
}

function unique(list) {
  return [...new Set(list)];
}

function collectDocs(targets) {
  return unique(targets.flatMap((target) => listMarkdownFromTarget(target))).sort();
}

function scanLegacyRoutesInOperationalDocs(files) {
  const offenders = [];
  for (const file of files) {
    const src = read(file);
    for (const token of LEGACY_ROUTE_TOKENS) {
      if (src.includes(token)) offenders.push(`${file}: contains legacy route token ${token}`);
    }
  }
  if (offenders.length) {
    fail(`Legacy route tokens found in operational docs:\n${offenders.map((x) => `- ${x}`).join("\n")}`);
  } else {
    ok("Operational docs contain no legacy route tokens");
  }
}

function scanUnresolvedMarkers(files) {
  const offenders = [];
  for (const file of files) {
    const src = read(file);
    for (const pattern of UNRESOLVED_MARKERS) {
      if (pattern.test(src)) offenders.push(`${file}: matches ${pattern}`);
    }
  }
  if (offenders.length) {
    fail(`Unresolved markers found in first-party docs:\n${offenders.map((x) => `- ${x}`).join("\n")}`);
  } else {
    ok("First-party docs contain no unresolved markers");
  }
}

function scanSpeculativeOperationalContent(files) {
  const offenders = [];
  for (const file of files) {
    const src = read(file);
    for (const pattern of SPECULATIVE_PATTERNS) {
      if (pattern.test(src)) offenders.push(`${file}: matches ${pattern}`);
    }
  }
  if (offenders.length) {
    fail(`Speculative phrasing found in operational docs:\n${offenders.map((x) => `- ${x}`).join("\n")}`);
  } else {
    ok("Operational docs contain no speculative roadmap phrasing");
  }
}

function verifyNoRemovedScriptReferences(files) {
  const offenders = [];

  for (const file of files) {
    const src = read(file);
    for (const command of REMOVED_SCRIPT_REFERENCES) {
      if (src.includes(command)) {
        offenders.push(`${file}: stale command reference "${command}"`);
      }
    }
  }

  if (offenders.length) {
    fail(`Stale script references found in docs:\n${offenders.map((x) => `- ${x}`).join("\n")}`);
  } else {
    ok("Docs do not reference removed/stale package scripts");
  }
}

function verifyNoRemovedFileReferences(files) {
  const offenders = [];

  for (const file of files) {
    const src = read(file);
    for (const removedPath of REMOVED_FILE_REFERENCES) {
      if (src.includes(removedPath)) {
        offenders.push(`${file}: stale file reference "${removedPath}"`);
      }
    }
  }

  if (offenders.length) {
    fail(`Stale file references found in docs:\n${offenders.map((x) => `- ${x}`).join("\n")}`);
  } else {
    ok("Docs do not reference removed helper scripts");
  }
}

function verifyNoStaleDocReferences(files) {
  const offenders = [];

  for (const file of files) {
    const src = read(file);
    for (const staleRef of STALE_DOC_REFERENCE_PATTERNS) {
      if (src.includes(staleRef)) {
        offenders.push(`${file}: stale doc reference "${staleRef}"`);
      }
    }
  }

  if (offenders.length) {
    fail(`Stale doc references found:\n${offenders.map((x) => `- ${x}`).join("\n")}`);
  } else {
    ok("Docs do not reference deleted legacy doc paths");
  }
}

function looksLikePath(token) {
  if (!token.includes("/")) return false;
  if (token.includes(" ")) return false;
  if (/^[a-zA-Z]+:\/\//.test(token)) return false;
  if (token.startsWith("#")) return false;
  if (token.startsWith("/")) return false; // route paths handled separately
  if (token.includes("{") || token.includes("}")) return false;
  if (token.includes("...")) return false;
  return true;
}

function isLocalEnvReference(token) {
  const cleaned = token.replace(/[),.;:]+$/g, "");
  return /(^|\/)\.env(\.[A-Za-z0-9_-]+)?$/.test(cleaned) || cleaned.includes(".env.local.d/");
}

function resolveDocPathReference(file, token) {
  // A `file.py:1357` or `file.py:478-489` citation is still a reference to
  // file.py. Stripping the line suffix before the existence check is what lets
  // docs cite a precise line, which is the citation style this repo asks for;
  // without it the gate quietly pushed authors toward vaguer references that
  // are harder to verify, which is the opposite of what it exists to protect.
  const cleaned = token
    .replace(/[),.;:]+$/g, "")
    .replace(/:\d+(?:-\d+)?$/, "");
  const candidates = [];

  if (cleaned.startsWith("./") || cleaned.startsWith("../")) {
    candidates.push(
      normalize(path.relative(repoRoot, path.resolve(path.dirname(path.join(repoRoot, file)), cleaned)))
    );
    if (cleaned.startsWith("./")) {
      candidates.push(normalize(cleaned.slice(2)));
    }
    return candidates;
  }

  const rootPrefixed = ["hushh-webapp/", "consent-protocol/", "docs/", "scripts/", "data/", "deploy/"];
  if (rootPrefixed.some((prefix) => cleaned.startsWith(prefix))) {
    candidates.push(normalize(cleaned));
    return candidates;
  }

  return [];
}

function verifyDocPathReferences(files) {
  const offenders = [];

  for (const file of files) {
    const src = read(file);
    const matches = src.matchAll(/`([^`\n]+)`/g);

    for (const match of matches) {
      const token = match[1].trim();
      if (!looksLikePath(token)) continue;
      if (token.includes("*")) continue;
      if (isLocalEnvReference(token)) continue;

      const resolved = resolveDocPathReference(file, token);
      if (resolved.length === 0) continue;
      // These are declared local/CI outputs, not source dependencies. Their
      // absence in a clean checkout is expected; tracking them is checked below.
      if (resolved.some((candidate) => candidate.startsWith("hushh-webapp/tmp/") ||
        GENERATED_ARTIFACT_DIRS.some((pattern) => {
          if (!pattern.includes("*")) return candidate === pattern || candidate.startsWith(`${pattern}/`);
          const expression = pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
          return new RegExp(`^${expression}$`).test(candidate);
        }))) continue;

      if (!resolved.some((candidate) => exists(candidate))) {
        offenders.push(`${file}: unresolved path reference \`${token}\` -> ${resolved.join(" OR ")}`);
      }
    }
  }

  if (offenders.length) {
    fail(`Unresolved doc path references found:\n${offenders.map((x) => `- ${x}`).join("\n")}`);
  } else {
    ok("Operational doc path references resolve on disk");
  }
}

function parseRoutesContract() {
  const src = read("hushh-webapp/lib/navigation/routes.ts");
  const financeBase =
    src.match(/export const KAI_MARKET_PATH\s*=\s*"([^"]+)"/)?.[1] ||
    "/one/kai";
  const routes = {};
  for (const match of src.matchAll(/\s+([A-Z_]+):\s*"([^"]+)"/g)) {
    routes[match[1]] = match[2];
  }
  for (const match of src.matchAll(/\s+([A-Z_]+):\s*buildKaiMarketRoute\("(market|portfolio|analysis)"\)/g)) {
    routes[match[1]] = `${financeBase}?tab=${match[2]}`;
  }
  return routes;
}

function verifyCanonicalRouteContract(operationalDocs) {
  const routes = parseRoutesContract();

  for (const [key, expected] of Object.entries(REQUIRED_CANONICAL_ROUTES)) {
    if (routes[key] !== expected) {
      fail(`hushh-webapp/lib/navigation/routes.ts mismatch for ${key}: expected ${expected}, found ${routes[key] ?? "<missing>"}`);
    }
  }

  if ("ONBOARDING_PREFERENCES_LEGACY" in routes) {
    fail("Legacy route key ONBOARDING_PREFERENCES_LEGACY must be removed from route contract");
  }

  const docsBody = operationalDocs.map((file) => read(file)).join("\n");
  for (const route of Object.values(REQUIRED_CANONICAL_ROUTES)) {
    if (!docsBody.includes(route)) {
      fail(`Operational docs missing canonical route reference: ${route}`);
    }
  }

  if (!process.exitCode) ok("Canonical route contract matches docs + runtime source");
}

function verifyNoGeneratedArtifacts() {
  const offenders = [];

  for (const dir of GENERATED_ARTIFACT_DIRS) {
    try {
      const tracked = execSync(`git ls-files -- "${dir}"`, {
        cwd: repoRoot,
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "utf8",
      })
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      if (tracked.length > 0) {
        offenders.push(`${dir} (tracked files present)`);
      }
    } catch {
      offenders.push(`${dir} (Git tracking could not be verified)`);
    }
  }

  if (offenders.length) {
    fail(`Generated evidence/report artifacts must not be tracked:\n${offenders.map((x) => `- ${x}`).join("\n")}`);
  } else {
    ok("No generated evidence/report artifacts are tracked");
  }
}

function verifyPublicDocContract() {
  const offenders = [];

  for (const file of PUBLIC_DOC_CONTRACT_TARGETS) {
    if (!exists(file)) {
      offenders.push(`${file}: missing canonical public doc`);
      continue;
    }

    const content = read(file);
    for (const rule of FORBIDDEN_PUBLIC_DOC_PATTERNS) {
      if (rule.pattern.test(content)) {
        offenders.push(`${file}: ${rule.message}`);
      }
      rule.pattern.lastIndex = 0;
    }
  }

  const requiredBootstrapDocs = ["README.md", "docs/development/guides/getting-started.md", "contributing.md"];
  for (const file of requiredBootstrapDocs) {
    const content = read(file);
    if (!content.includes("./bin/hushh bootstrap")) {
      offenders.push(`${file}: must include ./bin/hushh bootstrap in the canonical contributor surface`);
    }
  }

  if (offenders.length) {
    fail(`Public documentation contract violations found:\n${offenders.map((x) => `- ${x}`).join("\n")}`);
  } else {
    ok("Canonical public docs match the Hushh/root-CLI contract");
  }
}

function verifyRequiredOperationalMarkers() {
  const offenders = [];

  for (const rule of REQUIRED_OPERATIONAL_MARKERS) {
    if (!exists(rule.file)) {
      offenders.push(`${rule.file}: file missing`);
      continue;
    }
    const src = read(rule.file);
    for (const marker of rule.patterns) {
      if (!src.includes(marker)) {
        offenders.push(`${rule.file}: missing marker "${marker}"`);
      }
    }
  }

  if (offenders.length) {
    fail(`Required operational contract markers missing:\n${offenders.map((x) => `- ${x}`).join("\n")}`);
  } else {
    ok("Operational docs include current Kai market + stream contract markers");
  }
}

function verifyRequiredDensityMarkers() {
  const offenders = [];

  for (const rule of REQUIRED_DENSITY_MARKERS) {
    if (!exists(rule.file)) {
      offenders.push(`${rule.file}: file missing`);
      continue;
    }
    const src = read(rule.file);
    for (const marker of rule.patterns) {
      if (!src.includes(marker)) {
        offenders.push(`${rule.file}: missing marker "${marker}"`);
      }
    }
  }

  if (offenders.length) {
    fail(`Required density contract markers missing:\n${offenders.map((x) => `- ${x}`).join("\n")}`);
  } else {
    ok("Quality docs include the compact-density contract markers");
  }
}

function verifyRequiredDocIndexes() {
  const missing = [...REQUIRED_DOMAIN_INDEXES, ...REQUIRED_SOURCE_TREE_INDEXES].filter(
    (file) => !exists(file)
  );

  if (missing.length) {
    fail(`Required documentation indexes are missing:\n${missing.map((x) => `- ${x}`).join("\n")}`);
  } else {
    ok("Required documentation index files exist");
  }
}

function verifyRootDocHubLinks() {
  const rootDocs = read("docs/README.md");
  const missing = REQUIRED_ROOT_DOC_LINKS.filter((link) => !rootDocs.includes(link));

  if (missing.length) {
    fail(`docs/README.md is missing required north-star index links:\n${missing.map((x) => `- ${x}`).join("\n")}`);
  } else {
    ok("docs/README.md links to the required domain and source-tree indexes");
  }
}

function isVisualTierA(file) {
  if (VISUAL_TIER_A_EXTRA.has(file) || file.startsWith("docs/architecture/modules/")) {
    return true;
  }

  const normalized = normalize(file);
  const basename = path.basename(normalized);
  if (basename !== "README.md") {
    return false;
  }

  return (
    normalized.startsWith("docs/") ||
    normalized.startsWith("consent-protocol/docs/") ||
    normalized.startsWith("hushh-webapp/docs/")
  );
}

function extractVisualSection(src, heading) {
  const top = src.split(/\r?\n/).slice(0, 160).join("\n");
  const escapedHeading = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `^## ${escapedHeading}\\n+([\\s\\S]*?)(?=^##\\s|^#\\s|(?![\\s\\S]))`,
    "m"
  );
  return top.match(pattern);
}

function resolveMarkdownLink(file, target) {
  if (!target || target.startsWith("#") || /^[a-zA-Z]+:\/\//.test(target)) {
    return null;
  }

  const clean = target.split("#")[0].trim();
  if (!clean) {
    return null;
  }

  const absolute = path.resolve(path.dirname(path.join(repoRoot, file)), clean);
  return normalize(path.relative(repoRoot, absolute));
}

function verifyVisualCoverage() {
  const docs = collectDocs(VISUAL_DOC_TARGETS);
  const offenders = [];

  for (const file of docs) {
    const src = read(file);
    const mapMatch = extractVisualSection(src, "Visual Map");
    const contextMatch = extractVisualSection(src, "Visual Context");
    const tierA = isVisualTierA(file);
    // Module/system views own diagrams; navigation and leaf references may inherit one.
    const diagramOwner = (file.startsWith("docs/architecture/modules/") && !file.endsWith("/README.md")) ||
      ["docs/architecture/system.md", "docs/architecture/README.md"].includes(file);
    if (!mapMatch && !contextMatch && !diagramOwner) continue;

    if (diagramOwner) {
      if (!mapMatch) {
        offenders.push(`${file}: Tier A doc must contain ## Visual Map near the top`);
        continue;
      }
      if (!/```/.test(mapMatch[1] || "")) {
        offenders.push(`${file}: Visual Map must include a markdown-native diagram block`);
      }
      continue;
    }

    if (!mapMatch && !contextMatch) {
      offenders.push(`${file}: Tier B doc must contain ## Visual Map or ## Visual Context near the top`);
      continue;
    }

    if (contextMatch) {
      const links = [...contextMatch[1].matchAll(/\[[^\]]+\]\(([^)]+)\)/g)].map((match) =>
        match[1].trim()
      );
      if (links.length === 0) {
        offenders.push(`${file}: Visual Context must link to a canonical visual owner`);
        continue;
      }

      const resolvedTargets = links
        .map((link) => resolveMarkdownLink(file, link))
        .filter(Boolean);

      if (resolvedTargets.length === 0) {
        offenders.push(`${file}: Visual Context links do not resolve to local docs`);
        continue;
      }

      const validOwner = resolvedTargets.find((target) => exists(target) && isVisualTierA(target));
      if (!validOwner) {
        offenders.push(
          `${file}: Visual Context must include at least one existing Tier A visual owner link`
        );
      }
    }
  }

  if (offenders.length) {
    fail(`Visual coverage contract violations found:\n${offenders.map((x) => `- ${x}`).join("\n")}`);
  } else {
    ok("Maintained docs provide local or inherited visual coverage");
  }
}

function main() {
  const operationalDocs = collectDocs(OPERATIONAL_DOC_TARGETS);
  const firstPartyDocs = collectDocs(FIRST_PARTY_DOC_TARGETS);

  if (operationalDocs.length === 0) {
    fail("No operational docs were discovered to verify");
  }
  if (firstPartyDocs.length === 0) {
    fail("No first-party docs were discovered to verify");
  }

  scanLegacyRoutesInOperationalDocs(operationalDocs);
  scanUnresolvedMarkers(firstPartyDocs);
  scanSpeculativeOperationalContent(operationalDocs);
  verifyNoRemovedScriptReferences(firstPartyDocs);
  verifyNoRemovedFileReferences(firstPartyDocs);
  verifyNoStaleDocReferences(firstPartyDocs);
  verifyDocPathReferences(firstPartyDocs);
  verifyRequiredDocIndexes();
  verifyRootDocHubLinks();
  verifyVisualCoverage();
  verifyPublicDocContract();
  verifyCanonicalRouteContract(operationalDocs);
  verifyRequiredOperationalMarkers();
  verifyRequiredDensityMarkers();
  verifyNoGeneratedArtifacts();

  if (process.exitCode) {
    console.error("\nDocs/runtime parity verification FAILED");
    process.exit(1);
  }

  console.log("\nDocs/runtime parity verification PASSED");
}

main();
