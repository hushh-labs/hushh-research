#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hushh

import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { localOnlyWebTests } from "./local-only-web-tests.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(SCRIPT_DIR, "../..");
const REPO_ROOT = path.resolve(WEB_ROOT, "..");
const CORE_SCRIPT_NAMES = [
  "verify:account-session",
  "verify:vault-unlock",
  "test:consent-memory-parity",
  "verify:agent-chat-protocol",
];
const SOURCE_EXTENSIONS = new Set([".cjs", ".cts", ".js", ".jsx", ".mjs", ".mts", ".ts", ".tsx"]);
const MAX_CHANGED_FILE_BYTES = 256 * 1024;
const MAX_CHANGED_FILES = 500;
// The tracked web source is about 70 MiB. Past this budget every request runs every test.
const MAX_SOURCE_SCAN_BYTES = 128 * 1024 * 1024;
const MAX_IMPORT_GRAPH_STATES = 250_000;
const MAX_IMPORT_GRAPH_EDGES = 500_000;
const OTHER_OWNER_FILES = new Set([
  // Governance executes the selector contracts even inside mixed frontend PRs.
  "scripts/testing/affected-tests.mjs",
  "scripts/testing/affected-tests.test.mjs",
  // Governance runs executable scanner regressions; Web Core owns the checks.
  "scripts/architecture/verify-design-system.mjs",
  "scripts/architecture/verify-render-performance.mjs",
  "scripts/design/verify-apple-hierarchy.mjs",
  // This browser-flow harness is covered by the hosted browser contract lane.
  "scripts/testing/phone-conflict-flow.mjs",
  // Required UI Contracts executes these Node validators on every CI run.
  "scripts/architecture/ui-review-receipts.mjs",
  "scripts/architecture/verify-ui-contracts.mjs",
  "scripts/architecture/back-navigation.test.mjs",
  "scripts/voice/search-contracts.test.mjs",
  "scripts/voice/sync-search-contracts.mjs",
]);
const REGISTERED_CONTRACT_INPUTS = new Set([
  "app/register-phone/page.voice-action-contract.json",
  "contracts/kai/kai-action-gateway.vnext.json",
  "contracts/kai/one-capability-graph.v1.json",
  "contracts/kai/one-route-orchestration-index.v1.json",
  "cache-coherence-screen-manifest.generated.json",
  "frontend-native-surface-map.generated.json",
  "lib/navigation/app-route-layout.contract.json",
]);

// Pull requests into dev select bounded import closures. Merge groups always
// run the full un-trimmed Vitest suite, and pull requests into uat or main
// keep the wider selection below, so a narrow dev selection never removes
// coverage from the combined candidate.
const DEV_PULL_REQUEST_SELECTION = "dev-pull-request";
// Two hops from each test file (test -> module -> dependency, with pure
// re-export barrels transparent) mirrors scripts/ci/backend_test_selection.py
// DEPTH = 2 and stops shared utility cycles from fanning out small dev PRs to
// 800+ unrelated unit tests. Every merge_group runs the full Vitest suite.
const DEV_PULL_REQUEST_MAX_HOPS = 2;
// One runner finishes up to ~150 affected files faster than fanning out to
// three runners (each paying checkout + npm ci + uv + zsh bootstrap overhead).
const DEV_PULL_REQUEST_SHARD_THRESHOLD = 150;
// True repo-wide scanners inspect app/components/lib/packages across the whole
// webapp and must run on every frontend dev PR. Any newly added test that lists
// a directory is also treated as repo-wide by default (fail-closed) unless its
// narrow domain scope is registered in SCOPED_DOMAIN_SCANNERS below.
const TRUE_REPO_WIDE_SCANNERS = [
  "__tests__/components/iconography-motion.contract.test.ts",
  "__tests__/components/press-ripple.contract.test.tsx",
  "__tests__/components/shared-sheet-consumers.contract.test.tsx",
  "__tests__/contracts/app-css-variable-definitions.test.ts",
  "__tests__/lib/auth/application-owner-ratchet.contract.test.ts",
  "__tests__/lib/pkm/reserved-branches.test.ts",
  "__tests__/services/agent-intro-private-runtime.test.ts",
  "__tests__/ui/toast-two-line-ceiling.test.ts",
  "lib/contacts/__tests__/google-people-server-boundary.test.ts",
];
// Domain-scoped scanners inspect one feature directory or fixed contract set.
// Wide mode (uat/main/owner-route PRs) runs all of them; ordinary dev PRs run
// each one only when a changed file matches its scope (or reaches it via
// imports/direct edits). Every merge_group still runs the full Vitest suite.
const SCOPED_DOMAIN_SCANNERS = new Map([
  ["__tests__/api/backend-origin-routing.test.ts", /^(?:app\/api\/|lib\/runtime\/settings\.ts$)/],
  ["__tests__/app/dynamic-pages-with-request-nonce.test.ts", /^(?:app\/|proxy\.ts$|lib\/security\/headers\.ts$)/],
  ["__tests__/app/profile/profile-workspace-handoff-contract.test.ts", /^(?:app\/(?:one\/)?profile\/|components\/(?:profile|consent)\/|lib\/navigation\/routes\.ts$)/],
  ["__tests__/components/ambient-chrome-tabs.contract.test.ts", /^(?:components\/app-ui\/|app\/(?:globals\.css|providers\.tsx)$|lib\/navigation\/app-route-layout|packages\/morphy\/src\/ui\/ambient-chrome)/],
  ["__tests__/components/direct-messages-type-classes.contract.test.ts", /^components\/direct-messages\//],
  ["__tests__/components/finance-charts-animation.contract.test.ts", /^(?:components\/(?:finance|kai|ui\/chart)|app\/(?:kai|one\/(?:finance|kai|setup\/finance)|ria)\/|lib\/(?:finance|kai)\/)/],
  ["__tests__/components/location-area-header.contract.test.tsx", /^(?:components\/location\/|app\/globals\.css$|lib\/navigation\/back-navigation-graph\.ts$)/],
  ["__tests__/components/location-map-chrome.contract.test.tsx", /^(?:components\/(?:one-location|ui\/sheet)|app\/one\/location\/)/],
  ["__tests__/components/mail-corners.contract.test.ts", /^components\/gmail\//],
  ["__tests__/components/mail-send-label.contract.test.ts", /^components\/gmail\//],
  ["__tests__/devex-config.test.ts", /^(?:eslint\.config\.mjs|package\.json|tsconfig[^/]*\.json)$/],
  ["__tests__/lib/connector-artwork.test.tsx", /^(?:public\/icons\/connectors\/|lib\/profile\/connector-artwork|components\/agent\/connector-brand-mark)/],
  ["__tests__/lib/ui/page-marks.test.ts", /(?:\.css$|^lib\/ui\/page-marks\.ts$)/],
  ["__tests__/lib/vault-copy.test.ts", /^(?:components\/(?:vault|onboarding|auth|profile|agent)\/|lib\/vault\/|app\/(?:login|one\/vault)\/)/],
  ["__tests__/native/css-modules-pure.contract.test.ts", /(?:\.module\.s?css$|^app\/globals\.css$)/],
  ["__tests__/navigation/fullscreen-flow-top-clearance.contract.test.ts", /^(?:app\/|components\/app-ui\/|lib\/navigation\/app-route-layout)/],
  ["__tests__/scripts/direct-icon-imports.test.ts", /^(?:components\/icons\/|scripts\/testing\/direct-icon-imports\.ts$|vitest\.config\.ts$)/],
  ["__tests__/services/advisor-review-service.test.ts", /^(?:lib\/advisor-review\/|components\/(?:finance|ria|advisor))/],
  ["__tests__/services/cache-hit-rate-contract.test.ts", /^(?:lib\/(?:cache\/|services\/(?:cache|pkm))|components\/profile\/(?:pkm-|use-pkm-)|scripts\/architecture\/audit-cache-coherence|cache-coherence-screen-manifest|app\/.+\/page\.tsx$)/],
  ["__tests__/services/observability-route-map.test.ts", /^(?:app\/|lib\/observability\/)/],
  ["__tests__/voice/location-command-contract.test.ts", /^(?:components\/(?:one-location|location|one-voice)\/|app\/one\/location\/|lib\/(?:one-location|one-voice|kai\/actions|finance\/actions)\/|contracts\/kai\/|\.voice-action-contract\.json$)/],
]);
// Combined list retained for wide mode and backward-compatible repoWideScanners().
const REPO_WIDE_SCANNERS = [
  ...TRUE_REPO_WIDE_SCANNERS,
  ...SCOPED_DOMAIN_SCANNERS.keys(),
];
const DIRECTORY_LISTING = /\breaddir(?:Sync)?\b|\bglobSync\b|\bls-files\b|\bimport\.meta\.glob\b/;
// Slow, and the Web Unit verifiers already run the same check on the real tree.
const VERIFIER_OWNED_SCANNERS = new Set([
  "__tests__/scripts/native-plugin-contracts.test.ts",
]);
const DISK_READER = /["'](?:node:)?(?:fs|fs\/promises|child_process)["']/;

function relativeWebPath(repoPath) {
  if (!repoPath.startsWith("hushh-webapp/")) return null;
  return repoPath.slice("hushh-webapp/".length);
}

function isVitestFile(file) {
  return /^__(?:tests)__\/.+\.test\.[jt]sx?$/.test(file) ||
    /^(?:lib|components|app)\/.+\/__tests__\/.+\.test\.[jt]sx?$/.test(file);
}

function isRuntimeModule(file) {
  return SOURCE_EXTENSIONS.has(path.extname(file)) &&
    !file.endsWith(".d.ts") &&
    /^(?:app|components|hooks|lib|utils)\//.test(file) &&
    !file.startsWith("__tests__/") &&
    !file.includes("/__tests__/");
}

function isSharedDependency(file) {
  return /^(?:package(?:-lock)?\.json|vitest\.config\.[jt]s|vite\.config\.[jt]s|tsconfig[^/]*\.json)$/.test(file) ||
    file === "__tests__/setup.ts" ||
    file === "app/layout.tsx" ||
    file === "app/providers.tsx" ||
    /^(?:components\/(?:app-ui|ui)|lib\/capacitor)\//.test(file) ||
    /^lib\/services\/(?:api-service|auth-service|account-service)\.ts$/.test(file);
}

function isGlobalTestInput(file) {
  return /^(?:package(?:-lock)?\.json|vitest\.config\.[jt]s|vite\.config\.[jt]s|tsconfig[^/]*\.json)$/.test(file) ||
    file === "__tests__/setup.ts" || file.startsWith("__tests__/mocks/");
}

function isUnloadableByVitest(file) {
  // A unit test can reach these only by importing or naming them, and both are
  // checked first. Their build, lint and native owners run in other lanes.
  return /^(?:android|ios|public|scripts)\//.test(file) ||
    /^(?:eslint\.config\.mjs|next\.config(?:\.[a-z]+)?\.ts|playwright\.config\.ts|Dockerfile)$/.test(file);
}

function isRegisteredContractInput(file) {
  // All authored route action contracts share the UI compiler owner. Keep
  // these as graph inputs (not exclusions), so their consumers are tested.
  return REGISTERED_CONTRACT_INPUTS.has(file) ||
    /^app\/.+\/page\.voice-action-contract\.json$/.test(file) ||
    /^components\/.+\/[^/]+\.voice-action-contract\.json$/.test(file);
}

function isTestFixtureInput(file) {
  // Keep test helpers as related-test seeds: their importing tests still run.
  // Unknown runtime JSON retains conservative diagnostic coverage.
  return !isVitestFile(file) && (
    /^__tests__\/.+\.[jt]sx?$/.test(file) ||
    /^__tests__\/(?:.+\/)?fixtures\/.+\.json$/.test(file)
  );
}

function isOtherOwnerFile(file) {
  // The selected native jobs own these sources; Vitest cannot exercise them.
  return OTHER_OWNER_FILES.has(file) ||
    (file.startsWith("ios/") && file.endsWith(".swift")) ||
    /^android\/.+\.(?:kt|java)$/.test(file);
}

function readChangedFiles(env) {
  const inline = env.CI_CHANGED_FILES;
  const filePath = env.CI_CHANGED_FILES_FILE;
  if (inline && filePath) return { ok: false, reason: "ambiguous_changed_file_inputs" };

  let raw;
  if (filePath) {
    try {
      const fileInfo = lstatSync(filePath);
      if (!fileInfo.isFile() || fileInfo.isSymbolicLink() || fileInfo.size > MAX_CHANGED_FILE_BYTES) {
        return { ok: false, reason: "invalid_changed_files_file" };
      }
      raw = readFileSync(filePath, "utf8");
    } catch {
      return { ok: false, reason: "missing_changed_files_file" };
    }
  } else if (typeof inline === "string" && inline.length > 0) {
    if (Buffer.byteLength(inline, "utf8") > MAX_CHANGED_FILE_BYTES) {
      return { ok: false, reason: "changed_file_list_too_large" };
    }
    raw = inline;
  } else {
    return { ok: false, reason: "missing_changed_files" };
  }

  if (raw.includes("\0")) return { ok: false, reason: "malformed_changed_file_list" };
  const lines = raw.split(/\r?\n/).filter((line) => line.length > 0);
  if (lines.length > MAX_CHANGED_FILES) {
    return { ok: false, reason: lines.length === 0 ? "empty_changed_file_list" : "too_many_changed_files" };
  }

  const webFiles = new Set();
  for (const line of lines) {
    if (line !== line.trim() || line.includes("\\") || path.posix.isAbsolute(line) || /[\x00-\x1f\x7f]/.test(line)) {
      return { ok: false, reason: "malformed_changed_file_list" };
    }
    const normalized = path.posix.normalize(line);
    if (normalized !== line || normalized === "." || normalized.startsWith("../")) {
      return { ok: false, reason: "malformed_changed_file_list" };
    }
    const webFile = relativeWebPath(normalized);
    if (webFile) webFiles.add(webFile);
  }
  return { ok: true, files: [...webFiles].sort() };
}

function scriptTestFiles(script) {
  const vitestStart = script.indexOf("vitest run");
  if (vitestStart < 0) return [];
  const command = script.slice(vitestStart + "vitest run".length).split(/\s&&\s/, 1)[0];
  return [...command.matchAll(/(?:^|\s)(__tests__\/[A-Za-z0-9_./-]+\.test\.[jt]sx?)(?=\s|$)/g)]
    .map((match) => match[1]);
}

function coreTestFiles(repoRoot) {
  let packageJson;
  try {
    packageJson = JSON.parse(readFileSync(path.join(repoRoot, "hushh-webapp/package.json"), "utf8"));
  } catch {
    return { ok: false, reason: "invalid_web_package_manifest" };
  }
  const tests = new Set();
  for (const name of CORE_SCRIPT_NAMES) {
    const script = packageJson.scripts?.[name];
    if (typeof script !== "string") return { ok: false, reason: `missing_core_script_${name}` };
    const files = scriptTestFiles(script);
    if (files.length === 0) return { ok: false, reason: `missing_core_tests_${name}` };
    for (const file of files) {
      if (!existsSync(path.join(repoRoot, "hushh-webapp", file))) {
        return { ok: false, reason: `missing_core_test_file_${name}` };
      }
    }
    for (const file of files) tests.add(file);
  }
  return { ok: true, files: [...tests].sort() };
}

function accountDeletionClientFiles(repoRoot) {
  let script;
  try {
    script = readFileSync(path.join(repoRoot, "scripts/ci/account-deletion-check.sh"), "utf8");
  } catch {
    return { ok: false, reason: "missing_account_deletion_owner" };
  }
  const match = script.match(/vitest run[ \t]*\\\r?\n([\s\S]*?)--maxWorkers=2/);
  if (!match) return { ok: false, reason: "invalid_account_deletion_owner" };
  const files = [...match[1].matchAll(/(__tests__\/[A-Za-z0-9_./-]+\.test\.[jt]sx?)/g)]
    .map((entry) => entry[1]);
  if (files.length === 0 || new Set(files).size !== files.length) {
    return { ok: false, reason: "invalid_account_deletion_test_list" };
  }
  return { ok: true, files };
}

function listTrackedFiles(repoRoot) {
  let tracked;
  try {
    tracked = execFileSync("git", ["ls-files", "-z"], {
      cwd: repoRoot,
      encoding: "buffer",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 16 * 1024 * 1024,
    }).toString("utf8").split("\0").filter(Boolean);
  } catch {
    return null;
  }
  return tracked;
}

const requireFromHere = createRequire(import.meta.url);
let cachedTypeScript;

function loadTypeScriptParser() {
  if (cachedTypeScript !== undefined) return cachedTypeScript;
  try {
    cachedTypeScript = requireFromHere("../architecture/ui-source-index.mjs").ts;
  } catch {
    cachedTypeScript = null;
  }
  return cachedTypeScript;
}

function documentationHeaderOnly(repoRoot, file, base) {
  if (!/^[0-9a-f]{40}$/.test(base || "") ||
      !/^components\/app-ui\/.+\.tsx?$/.test(file)) return false;
  const ts = loadTypeScriptParser();
  if (!ts) return false;
  try {
    const before = execFileSync("git", ["show", `${base}:hushh-webapp/${file}`], {
      cwd: repoRoot, encoding: "utf8", maxBuffer: MAX_CHANGED_FILE_BYTES,
      stdio: ["ignore", "pipe", "ignore"], timeout: 10_000,
    });
    const after = readFileSync(path.join(repoRoot, "hushh-webapp", file), "utf8");
    const suffix = (source) => {
      const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true,
        file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      if (parsed.parseDiagnostics.length || !parsed.statements.length) return null;
      const start = parsed.statements[0].getStart(parsed);
      const header = source.slice(0, start);
      // Only plain leading documentation is exempt. Compiler directives,
      // triple-slash references and every executable byte remain inputs.
      if (!/^\s*(?:\/\*\*[\s\S]*?\*\/\s*)*$/.test(header) ||
          /[@#]|__PURE__|__NO_SIDE_EFFECTS__|sourceMappingURL|sourceURL|<reference/.test(header)) return null;
      return source.slice(start);
    };
    const original = suffix(before);
    return original !== null && original === suffix(after);
  } catch {
    return false;
  }
}

function isSourceDeclaration(node, ts) {
  return ts.isVariableDeclaration(node) || ts.isParameter(node) ||
    ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) ||
    ts.isClassDeclaration(node) || ts.isClassExpression(node) ||
    ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) ||
    ts.isEnumDeclaration(node) || ts.isModuleDeclaration(node) ||
    ts.isTypeParameterDeclaration(node) || ts.isImportClause(node) ||
    ts.isImportSpecifier(node) || ts.isNamespaceImport(node) ||
    ts.isImportEqualsDeclaration(node) || ts.isBindingElement(node);
}

function stringLiteralValue(node, ts) {
  return node && (ts.isStringLiteralLike(node) || ts.isNoSubstitutionTemplateLiteral(node))
    ? node.text
    : null;
}

function constantStringBindings(sourceFile, ts) {
  const declarations = new Map();
  const topLevelStrings = new Map();
  const visit = (node) => {
    if (isSourceDeclaration(node, ts) && node.name && ts.isIdentifier(node.name)) {
      declarations.set(node.name.text, (declarations.get(node.name.text) ?? 0) + 1);
    }
    ts.forEachChild(node, visit);
  };
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement) ||
        (statement.declarationList.flags & ts.NodeFlags.Const) === 0) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name)) continue;
      topLevelStrings.set(declaration.name.text, stringLiteralValue(declaration.initializer, ts));
    }
  }
  visit(sourceFile);
  return {
    declarations,
    resolve(identifier) {
      return declarations.get(identifier) === 1
        ? topLevelStrings.get(identifier) ?? null
        : null;
    },
  };
}

function isImportMetaUrl(node, ts) {
  return ts.isPropertyAccessExpression(node) && node.name.text === "url" &&
    ts.isMetaProperty(node.expression) && node.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
    node.expression.name.text === "meta";
}

function createRequireBindings(sourceFile, bindings, ts) {
  const importedCreateRequire = new Set();
  const safeAliases = new Set();
  const unresolvedAliases = new Set();
  const safeInitializers = new Set();
  let unprovedAlias = false;
  const aliasCandidates = [];
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) ||
        !["module", "node:module"].includes(statement.moduleSpecifier.text)) continue;
    const named = statement.importClause?.namedBindings;
    if (!named || !ts.isNamedImports(named)) continue;
    for (const element of named.elements) {
      if ((element.propertyName ?? element.name).text === "createRequire") {
        importedCreateRequire.add(element.name.text);
      }
    }
  }
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isIdentifier(node.name) && ts.isIdentifier(node.initializer)) {
        aliasCandidates.push({ aliases: [node.name.text], source: node.initializer.text });
      } else if (ts.isIdentifier(node.name) && ts.isPropertyAccessExpression(node.initializer) &&
          node.initializer.name.text === "resolve" && ts.isIdentifier(node.initializer.expression)) {
        aliasCandidates.push({ aliases: [node.name.text], source: node.initializer.expression.text });
      } else if (ts.isObjectBindingPattern(node.name) && ts.isIdentifier(node.initializer)) {
        aliasCandidates.push({
          aliases: node.name.elements.flatMap((element) =>
            ts.isIdentifier(element.name) ? [element.name.text] : []),
          source: node.initializer.text,
        });
      }
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const alias = node.name.text;
      const initializer = node.initializer;
      const factoryExpression = ts.isCallExpression(initializer) ? initializer.expression : initializer;
      const createRequireName = ts.isIdentifier(factoryExpression) ? factoryExpression.text : null;
      const isFactoryCall = ts.isCallExpression(initializer) &&
        ((createRequireName === "createRequire" ||
          (createRequireName !== null && importedCreateRequire.has(createRequireName))) ||
          (ts.isPropertyAccessExpression(factoryExpression) && factoryExpression.name.text === "createRequire"));
      const isFactoryReference = ts.isIdentifier(initializer) &&
          (initializer.text === "createRequire" || importedCreateRequire.has(initializer.text)) ||
        ts.isPropertyAccessExpression(initializer) && initializer.name.text === "createRequire";
      if (isFactoryCall || isFactoryReference) {
        const trustedFactory = createRequireName !== null && importedCreateRequire.has(createRequireName) &&
          bindings.declarations.get(createRequireName) === 1;
        if (isFactoryCall && trustedFactory && bindings.declarations.get(alias) === 1 &&
            initializer.arguments.length === 1 && isImportMetaUrl(initializer.arguments[0], ts)) {
          safeAliases.add(alias);
          safeInitializers.add(initializer);
        } else {
          unresolvedAliases.add(alias);
          unprovedAlias = true;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  const loaderAliases = new Set(["require", ...safeAliases, ...unresolvedAliases]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const candidate of aliasCandidates) {
      if (!loaderAliases.has(candidate.source)) continue;
      for (const alias of candidate.aliases) {
        if (loaderAliases.has(alias)) continue;
        loaderAliases.add(alias);
        unresolvedAliases.add(alias);
        unprovedAlias = true;
        changed = true;
      }
    }
  }
  return { safeAliases, unresolvedAliases, safeInitializers, importedCreateRequire, unprovedAlias };
}

function resolveImportTarget(specifier, importerPath, scan, ts) {
  let resolvedModule;
  try {
    resolvedModule = ts.resolveModuleName(
      specifier,
      importerPath,
      scan.compilerOptions,
      ts.sys,
      scan.resolutionCache,
    ).resolvedModule;
  } catch {
    return { error: "import_resolution_failed" };
  }
  if (!resolvedModule) {
    const specifierPath = specifier.split("?", 1)[0];
    const extension = path.extname(specifierPath);
    if (extension && !SOURCE_EXTENSIONS.has(extension) && extension !== ".json") {
      return { external: true };
    }
    const local = specifier.startsWith("./") || specifier.startsWith("../") ||
      specifier.startsWith("/") || Object.keys(scan.compilerOptions.paths ?? {}).some((alias) => {
        const [prefix, suffix] = alias.split("*");
        return specifier.startsWith(prefix) && (!suffix || specifier.endsWith(suffix));
      });
    return local ? { error: "unresolved_local_import" } : { external: true };
  }
  const absolutePath = path.resolve(resolvedModule.resolvedFileName);
  const repoPath = path.relative(scan.repoRoot, absolutePath).split(path.sep).join("/");
  if (repoPath.startsWith("../") || path.isAbsolute(repoPath)) {
    return absolutePath.split(path.sep).includes("node_modules")
      ? { external: true }
      : { error: "import_graph_escapes_repository" };
  }
  if (repoPath.split("/").some((part) => [".git", ".next", "node_modules"].includes(part))) {
    return { external: true };
  }
  if (!scan.tracked.has(repoPath)) return { error: "untracked_local_import" };
  const webPath = relativeWebPath(repoPath);
  return {
    repoPath,
    absolutePath,
    webPath,
    changed: webPath !== null && scan.changed.has(path.normalize(webPath)),
    source: SOURCE_EXTENSIONS.has(path.extname(repoPath)),
  };
}

function sourceImportGraphNode(repoPath, scan, ts) {
  if (scan.nodes.has(repoPath)) return scan.nodes.get(repoPath);
  const fullPath = path.join(scan.repoRoot, repoPath);
  let source;
  try {
    const size = statSync(fullPath).size;
    scan.bytesRead += size;
    if (scan.bytesRead > MAX_SOURCE_SCAN_BYTES) return { error: "import_scan_limit_exceeded" };
    source = readFileSync(fullPath, "utf8");
  } catch {
    return { error: "unable_to_read_import_graph" };
  }
  const extension = path.extname(fullPath);
  const scriptKind = extension === ".jsx" || extension === ".tsx"
    ? ts.ScriptKind.TSX
    : [".cjs", ".js", ".mjs"].includes(extension) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(fullPath, source, ts.ScriptTarget.Latest, true, scriptKind);
  if (sourceFile.parseDiagnostics.length > 0) return { error: "unable_to_parse_import_graph" };
  const bindings = constantStringBindings(sourceFile, ts);
  const requireBindings = createRequireBindings(sourceFile, bindings, ts);
  const edges = [];
  const mocked = [];
  const actual = [];
  let mocksAreExact = true;
  let unresolvedComputed = requireBindings.unprovedAlias;
  let error = null;
  const addSpecifier = (specifier, dynamic) => {
    scan.edgeCount += 1;
    if (scan.edgeCount > MAX_IMPORT_GRAPH_EDGES) {
      error = "import_graph_edge_limit_exceeded";
      return;
    }
    const target = resolveImportTarget(specifier, fullPath, scan, ts);
    if (target.error) {
      error = target.error;
      return;
    }
    if (target.external) return;
    edges.push({ dynamic, ...target });
  };
  const requireReceiverIsKnown = (name) => {
    if (requireBindings.safeAliases.has(name)) return true;
    if (requireBindings.unresolvedAliases.has(name)) return false;
    return name === "require" && !bindings.declarations.has(name);
  };
  const requireSpecifier = (call) => {
    if (call.arguments.length === 0) return null;
    const argument = call.arguments[0];
    const literal = stringLiteralValue(argument, ts);
    return literal ?? (ts.isIdentifier(argument) ? bindings.resolve(argument.text) : null);
  };
  const visitMockCall = (node) => {
    const method = node.expression.name.text;
    const specifier = stringLiteralValue(node.arguments[0], ts);
    if (/unmock/i.test(method)) mocksAreExact = false;
    if (method !== "mock" && method !== "importActual") return;
    const target = specifier === null ? null : resolveImportTarget(specifier, fullPath, scan, ts);
    if (method === "importActual") {
      if (specifier === null) mocksAreExact = false;
      else if (target.repoPath) actual.push(target.repoPath);
      return;
    }
    // A factory without parameters cannot ask Vitest for the original module,
    // so nothing behind that import runs in this test.
    const factory = node.arguments[1];
    if (target?.repoPath && factory && factory.parameters?.length === 0 &&
        (ts.isArrowFunction(factory) || ts.isFunctionExpression(factory))) mocked.push(target.repoPath);
  };
  const visit = (node) => {
    if (error) return;
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        ["vi", "vitest"].includes(node.expression.expression.text)) visitMockCall(node);
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly && ts.isStringLiteralLike(node.moduleSpecifier)) {
      addSpecifier(node.moduleSpecifier.text, false);
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      addSpecifier(node.moduleSpecifier.text, false);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) &&
        node.moduleReference.expression && ts.isStringLiteralLike(node.moduleReference.expression)) {
      addSpecifier(node.moduleReference.expression.text, false);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length > 0) {
      const argument = node.arguments[0];
      let specifier = stringLiteralValue(argument, ts);
      if (specifier === null && ts.isIdentifier(argument)) specifier = bindings.resolve(argument.text);
      if (specifier === null) unresolvedComputed = true;
      else addSpecifier(specifier, true);
    } else if (ts.isCallExpression(node) &&
        ((ts.isIdentifier(node.expression) &&
          (node.expression.text === "createRequire" ||
            requireBindings.importedCreateRequire.has(node.expression.text))) ||
          (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "createRequire"))) {
      if (!requireBindings.safeInitializers.has(node)) unresolvedComputed = true;
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) &&
        (node.expression.text === "require" || requireBindings.safeAliases.has(node.expression.text) ||
          requireBindings.unresolvedAliases.has(node.expression.text))) {
      if (!requireReceiverIsKnown(node.expression.text)) unresolvedComputed = true;
      else {
        const specifier = requireSpecifier(node);
        if (specifier === null) unresolvedComputed = true;
        else addSpecifier(specifier, true);
      }
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "resolve" && ts.isIdentifier(node.expression.expression) &&
        (node.expression.expression.text === "require" ||
          requireBindings.safeAliases.has(node.expression.expression.text) ||
          requireBindings.unresolvedAliases.has(node.expression.expression.text))) {
      const receiver = node.expression.expression.text;
      if (!requireReceiverIsKnown(receiver)) unresolvedComputed = true;
      else {
        const specifier = requireSpecifier(node);
        if (specifier === null) unresolvedComputed = true;
        else addSpecifier(specifier, true);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  const pureBarrel = sourceFile.statements.length > 0 && sourceFile.statements.every((statement) =>
    (ts.isExportDeclaration(statement) && Boolean(statement.moduleSpecifier)) ||
    (ts.isImportDeclaration(statement) && Boolean(statement.importClause?.isTypeOnly)),
  );
  const node = error ? { error } : {
    edges,
    unresolvedComputed,
    mocked: mocksAreExact ? mocked : [],
    actual,
    pureBarrel,
    // Only tests, their helpers and scripts can hold source-reading contracts.
    text: isRuntimeModule(relativeWebPath(repoPath) ?? "") ? null : source,
  };
  scan.nodes.set(repoPath, node);
  return node;
}

function testNamesFile(text, file) {
  if (text.includes(file)) return true;
  const parts = file.split("/");
  const directory = parts.slice(0, -1).join("/");
  if (parts.length > 2 && text.includes(directory)) return true;
  return text.includes(parts.at(-1)) && (parts.length < 2 || text.includes(parts.at(-2)));
}

// The tests whose executed modules include a changed file within `maxHops`
// (with pure re-export barrels transparent), or whose source (or a helper they
// load) names that file and reads from disk. Modules a test replaces with a
// complete factory, and everything only reachable through them, do not run.
function unitTestsReaching(scan, unitRoots, changedFiles, { maxHops = DEV_PULL_REQUEST_MAX_HOPS } = {}) {
  const changed = new Set(changedFiles.map((file) => `hushh-webapp/${file}`));
  const owned = new Set();
  const tests = new Set();
  for (const root of unitRoots) {
    const { mocked } = scan.nodes.get(root);
    const replaced = new Set(mocked);
    const distances = new Map([[root, 0]]);
    const queue = [root];
    let head = 0;
    while (head < queue.length) {
      const current = queue[head++];
      const depth = distances.get(current);
      if (depth >= maxHops) continue;
      const node = scan.nodes.get(current);
      if (!node) continue;
      const neighbors = [];
      for (const edge of node.edges) {
        if (!replaced.has(edge.repoPath)) neighbors.push(edge.repoPath);
      }
      for (const actualPath of node.actual) neighbors.push(actualPath);
      for (const next of neighbors) {
        const stepCost = scan.nodes.get(next)?.pureBarrel ? 0 : 1;
        const nextDepth = depth + stepCost;
        if (nextDepth > maxHops) continue;
        if ((distances.get(next) ?? Infinity) <= nextDepth) continue;
        distances.set(next, nextDepth);
        queue.push(next);
      }
    }
    const test = relativeWebPath(root);
    // A computed import could load anything, so its whole test always runs.
    if ([...distances.keys()].some((file) => scan.nodes.get(file)?.unresolvedComputed)) tests.add(test);
    const readers = [...distances.keys()].map((file) => scan.nodes.get(file)?.text)
      .filter((text) => text && DISK_READER.test(text));
    for (const file of changed) {
      const webFile = relativeWebPath(file);
      const name = webFile.replace(/\.[jt]sx?$/, "");
      if (distances.has(file) || readers.some((text) => testNamesFile(text, webFile)) ||
          (!scan.tracked.has(file) && scan.nodes.get(root).text.includes(name))) {
        owned.add(webFile);
        tests.add(test);
      }
    }
  }
  return { tests, owned };
}

function repoWideScanners(repoRoot, { tracked = listTrackedFiles(repoRoot), changedFiles } = {}) {
  const units = new Set((tracked ?? []).map(relativeWebPath).filter((file) => file && isVitestFile(file)));
  const scoped = Array.isArray(changedFiles);
  const candidates = scoped
    ? TRUE_REPO_WIDE_SCANNERS.filter((file) => units.has(file))
    : REPO_WIDE_SCANNERS.filter((file) => units.has(file));
  if (scoped) {
    for (const [scanner, pattern] of SCOPED_DOMAIN_SCANNERS) {
      if (units.has(scanner) && changedFiles.some((file) => pattern.test(file))) {
        candidates.push(scanner);
      }
    }
  }
  for (const file of units) {
    if (VERIFIER_OWNED_SCANNERS.has(file)) continue;
    if (scoped && SCOPED_DOMAIN_SCANNERS.has(file)) continue;
    try {
      if (DIRECTORY_LISTING.test(readFileSync(path.join(repoRoot, "hushh-webapp", file), "utf8"))) {
        candidates.push(file);
      }
    } catch {
      // A missing checkout file is reported by the selection that names it.
    }
  }
  return [...new Set(candidates)].sort();
}

function dynamicImportRisk(repoRoot, changedFiles, { exactUnits = false } = {}) {
  const tracked = listTrackedFiles(repoRoot);
  if (!tracked) return { reason: "unable_to_inspect_import_graph", directTests: [] };
  const ts = loadTypeScriptParser();
  if (!ts) return { reason: "typescript_parser_unavailable", directTests: [] };
  const webRoot = path.join(repoRoot, "hushh-webapp");
  const configPath = path.join(webRoot, "tsconfig.json");
  let config;
  try {
    config = ts.readConfigFile(configPath, ts.sys.readFile);
  } catch {
    return { reason: "typescript_config_unavailable", directTests: [] };
  }
  if (config.error) return { reason: "typescript_config_unavailable", directTests: [] };
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, webRoot, { allowJs: true }, configPath);
  if (parsed.errors.length > 0) return { reason: "typescript_config_invalid", directTests: [] };
  const compilerOptions = { ...parsed.options, allowJs: true, resolveJsonModule: true };
  const trackedSet = new Set(tracked);
  const runtimeRoots = [];
  const unitRoots = [];
  for (const repoPath of tracked) {
    if (!SOURCE_EXTENSIONS.has(path.extname(repoPath)) ||
        repoPath.split("/").some((part) => [".git", ".next", "node_modules"].includes(part))) continue;
    const webPath = relativeWebPath(repoPath);
    if (webPath === null) continue;
    if (isRuntimeModule(webPath)) runtimeRoots.push(repoPath);
    else if (isVitestFile(webPath)) unitRoots.push(repoPath);
  }
  const changed = new Set(changedFiles.map((file) => path.normalize(file)));
  const scan = {
    repoRoot,
    tracked: trackedSet,
    changed,
    compilerOptions,
    resolutionCache: ts.createModuleResolutionCache(
      repoRoot,
      ts.sys.useCaseSensitiveFileNames ? (name) => name : (name) => name.toLowerCase(),
      compilerOptions,
    ),
    nodes: new Map(),
    bytesRead: 0,
    edgeCount: 0,
  };
  const graphQueue = [];
  const scheduled = new Set();
  const enqueue = (repoPath) => {
    if (scheduled.has(repoPath)) return true;
    if (scheduled.size >= MAX_IMPORT_GRAPH_STATES) return false;
    scheduled.add(repoPath);
    graphQueue.push(repoPath);
    return true;
  };
  for (const repoPath of [...runtimeRoots, ...unitRoots]) {
    if (!enqueue(repoPath)) {
      return { reason: "import_graph_state_limit_exceeded", directTests: [] };
    }
  }
  while (graphQueue.length > 0) {
    const repoPath = graphQueue.pop();
    const node = sourceImportGraphNode(repoPath, scan, ts);
    if (node.error) return { reason: node.error, directTests: [] };
    for (const edge of node.edges) {
      if (edge.source && !enqueue(edge.repoPath)) {
        return { reason: "import_graph_state_limit_exceeded", directTests: [] };
      }
    }
  }

  const reverseEdges = new Map();
  const allReverseEdges = new Map();
  for (const [repoPath, node] of scan.nodes) {
    for (const edge of node.edges) {
      const allParents = allReverseEdges.get(edge.repoPath) ?? [];
      allParents.push(repoPath);
      allReverseEdges.set(edge.repoPath, allParents);
      if (!edge.source) continue;
      const parents = reverseEdges.get(edge.repoPath) ?? [];
      parents.push(repoPath);
      reverseEdges.set(edge.repoPath, parents);
    }
  }

  const runtimeReachable = new Set();
  const dynamicTriggers = new Set();
  const runtimeQueue = [...runtimeRoots];
  while (runtimeQueue.length > 0) {
    const repoPath = runtimeQueue.pop();
    if (runtimeReachable.has(repoPath)) continue;
    runtimeReachable.add(repoPath);
    const node = scan.nodes.get(repoPath);
    if (node.unresolvedComputed) {
      return { reason: "computed_dynamic_import_dependency", directTests: [] };
    }
    for (const edge of node.edges) {
      if (edge.dynamic && edge.changed) {
        // A resolved dynamic edge has a bounded reverse graph just like a
        // static import. Explicitly schedule its test owners; do not assume
        // Vitest's related selection follows runtime import expressions.
        dynamicTriggers.add(repoPath);
      }
      if (edge.source) runtimeQueue.push(edge.repoPath);
    }
  }

  if (exactUnits) return { reason: null, ...unitTestsReaching(scan, unitRoots, changedFiles) };

  const unitRootSet = new Set(unitRoots);
  const triggers = new Set(dynamicTriggers);
  for (const [repoPath, node] of scan.nodes) {
    if (runtimeReachable.has(repoPath)) continue;
    if (node.unresolvedComputed || node.edges.some((edge) => edge.dynamic && edge.changed)) {
      triggers.add(repoPath);
    }
  }
  const directTests = new Set();
  const ownerQueue = [...triggers];
  const ownerAncestors = new Set();
  while (ownerQueue.length > 0) {
    const repoPath = ownerQueue.pop();
    if (ownerAncestors.has(repoPath)) continue;
    ownerAncestors.add(repoPath);
    if (unitRootSet.has(repoPath)) directTests.add(relativeWebPath(repoPath));
    for (const parent of reverseEdges.get(repoPath) ?? []) ownerQueue.push(parent);
  }
  // Ownerless runtime dynamic imports still need diagnostic coverage. A
  // different owned import must not conceal an unowned changed edge.
  for (const trigger of dynamicTriggers) {
    const pending = [trigger], visited = new Set();
    let owned = false;
    while (pending.length > 0) {
      const current = pending.pop();
      if (visited.has(current)) continue;
      visited.add(current);
      if (unitRootSet.has(current)) owned = true;
      for (const parent of reverseEdges.get(current) ?? []) pending.push(parent);
    }
    if (!owned) return { reason: "dynamic_import_dependency", directTests: [] };
  }
  const reverseQueue = changedFiles.map((file) => `hushh-webapp/${file.split(path.sep).join("/")}`);
  const reverseVisited = new Set();
  const reverseUnitTests = new Set();
  while (reverseQueue.length > 0) {
    const current = reverseQueue.pop();
    if (reverseVisited.has(current)) continue;
    reverseVisited.add(current);
    if (unitRootSet.has(current)) reverseUnitTests.add(relativeWebPath(current));
    for (const parent of allReverseEdges.get(current) ?? []) reverseQueue.push(parent);
  }
  return {
    reason: null,
    directTests: [...directTests].sort(),
    estimatedRelatedTests: reverseUnitTests.size,
  };
}

function sourceRisk(repoRoot, files, level) {
  for (const file of files) {
    if (isSharedDependency(file)) return { reason: "shared_dependency", directTests: [] };
    if (isVitestFile(file)) {
      const fullPath = path.join(repoRoot, "hushh-webapp", file);
      if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
        return { reason: "missing_changed_test", directTests: [] };
      }
      continue;
    }
    if (isRegisteredContractInput(file) || isTestFixtureInput(file)) {
      const fullPath = path.join(repoRoot, "hushh-webapp", file);
      if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
        return { reason: "missing_changed_source", directTests: [] };
      }
      continue;
    }
    if (!isRuntimeModule(file)) return { reason: "unknown_changed_file_type", directTests: [] };
    const fullPath = path.join(repoRoot, "hushh-webapp", file);
    if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
      return { reason: "missing_changed_source", directTests: [] };
    }
  }
  const sourceFiles = files.filter((file) =>
    isRuntimeModule(file) || isRegisteredContractInput(file) || isTestFixtureInput(file));
  if (sourceFiles.length === 0) return { reason: null, directTests: [], estimatedRelatedTests: 0 };
  if (level === "focused" || level === "release") {
    return dynamicImportRisk(repoRoot, sourceFiles);
  }
  return { reason: null, directTests: [], estimatedRelatedTests: 0 };
}

function committedTestDeletion(repoRoot, file, base) {
  if (!isVitestFile(file) || existsSync(path.join(repoRoot, "hushh-webapp", file)) ||
      !/^[0-9a-f]{40}$/.test(base || "")) return false;
  const repoPath = `hushh-webapp/${file}`;
  try {
    // Compare committed trees: an accidentally missing checkout file or an
    // unproven path must still trigger conservative coverage.
    return execFileSync("git", ["diff", "--name-only", "--diff-filter=D", base, "HEAD", "--", repoPath],
      { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim() === repoPath;
  } catch {
    return false;
  }
}

function committedDeletions(repoRoot, base) {
  if (!/^[0-9a-f]{40}$/.test(base || "")) return new Set();
  try {
    return new Set(execFileSync("git", ["diff", "--name-only", "--diff-filter=D", "--no-renames", base, "HEAD", "--", "hushh-webapp"],
      { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim().split("\n").filter(Boolean).map(relativeWebPath));
  } catch {
    return new Set();
  }
}

function devPullRequestUnits(repoRoot, files, base) {
  if (files.some(isGlobalTestInput)) return { reason: "global_test_input" };
  const deleted = committedDeletions(repoRoot, base);
  for (const file of files) {
    const fullPath = path.join(repoRoot, "hushh-webapp", file);
    if (!deleted.has(file) && (!existsSync(fullPath) || !statSync(fullPath).isFile())) {
      return { reason: isVitestFile(file) ? "missing_changed_test" : "missing_changed_source" };
    }
  }
  const risk = dynamicImportRisk(repoRoot, files, { exactUnits: true });
  if (risk.reason) return risk;
  const unowned = files.find((file) => !risk.owned.has(file) && !isVitestFile(file) &&
    !isRuntimeModule(file) && !isTestFixtureInput(file) && !isUnloadableByVitest(file) &&
    // Styles never selected unit tests; UI Contracts compiles these contracts.
    !file.endsWith(".css") && !isRegisteredContractInput(file));
  if (unowned) return { reason: "unowned_changed_file", unowned };
  return {
    reason: null,
    tests: [...new Set([...risk.tests,
      ...files.filter((file) => isVitestFile(file) && !deleted.has(file))])].sort(),
  };
}

/** vitest.config.ts leaves local-only files out of hosted runs, so never name one. */
function buildPlan({ env = process.env, repoRoot = REPO_ROOT } = {}) {
  const localOnly = new Set(localOnlyWebTests(env));
  const plan = selectPlan({ env, repoRoot, localOnly });
  if (localOnly.size === 0 || plan.effectiveLevel === "diagnostic") return plan;
  const keep = (file) => !localOnly.has(file);
  const directFiles = plan.directFiles.filter(keep);
  return { ...plan, directFiles, coreFiles: plan.coreFiles.filter(keep),
    noUnitImpact: plan.noUnitImpact ||
      (plan.effectiveLevel === "focused" && plan.relatedFiles.length === 0 && directFiles.length === 0) };
}

function selectPlan({ env, repoRoot, localOnly }) {
  const rawLevel = env.CI_VALIDATION_LEVEL;
  const requestedLevel = rawLevel || "diagnostic";
  const devPullRequest =
    requestedLevel === "focused" &&
    env.CI_UNIT_SELECTION === DEV_PULL_REQUEST_SELECTION &&
    (!env.GITHUB_EVENT_NAME || env.GITHUB_EVENT_NAME === "pull_request");
  const base = {
    requestedLevel,
    effectiveLevel: "diagnostic",
    fallbackReason: null,
    changedFiles: [],
    relatedFiles: [],
    directFiles: [],
    coreFiles: [],
    excludeFiles: [],
    accountDeletionClientOwner: false,
    noUnitImpact: false,
  };

  if (!["focused", "release", "diagnostic"].includes(requestedLevel)) {
    return { ...base, fallbackReason: "unknown_validation_level" };
  }
  if (requestedLevel === "diagnostic") {
    return { ...base, fallbackReason: null };
  }
  // Every merge_group (dev, uat, main, uat-isolated, integration/pr-train) runs
  // the 100% full un-trimmed Vitest matrix across all 3 shards. Affected-only
  // narrowing applies exclusively to pull_request events targeting dev.
  if (env.GITHUB_EVENT_NAME === "merge_group") {
    return { ...base, effectiveLevel: "diagnostic", fallbackReason: "merge_group_full_suite" };
  }

  const changed = readChangedFiles(env);
  if (!changed.ok) return { ...base, fallbackReason: changed.reason };
  // Presentation diagnostics and receipts are not unit-runtime inputs.
  // A shared file's plain documentation header must not select the full suite.
  const unitFiles = changed.files.filter((file) =>
    !/^(?:contracts\/ui-review\/|docs\/|e2e\/)/.test(file) &&
    !isOtherOwnerFile(file) &&
    !localOnly.has(file.replace(/^hushh-webapp\//, "")) &&
    !file.endsWith(".md") && !file.endsWith(".css") &&
    !committedTestDeletion(repoRoot, file, env.CI_IMPACT_BASE_SHA) &&
    !documentationHeaderOnly(repoRoot, file, env.CI_IMPACT_BASE_SHA));
  const styles = changed.files.filter((file) => file.endsWith(".css"));
  const removedTests = changed.files.filter((file) => committedTestDeletion(repoRoot, file, env.CI_IMPACT_BASE_SHA));
  const scannerInputs = [...unitFiles, ...styles, ...removedTests];
  const scanners = scannerInputs.length > 0
    ? repoWideScanners(repoRoot, devPullRequest ? { changedFiles: scannerInputs } : {})
    : [];
  if (requestedLevel === "focused" && unitFiles.length === 0 && !(devPullRequest && styles.length > 0)) {
    return { ...base, effectiveLevel: "focused", changedFiles: changed.files, directFiles: scanners,
      noUnitImpact: scanners.length === 0 };
  }
  if (devPullRequest) {
    const selection = devPullRequestUnits(repoRoot, [...unitFiles, ...styles], env.CI_IMPACT_BASE_SHA);
    if (selection.reason) {
      return { ...base, changedFiles: changed.files, fallbackReason: selection.reason, fallbackFile: selection.unowned };
    }
    const deletion = accountDeletionClientFiles(repoRoot);
    if (!deletion.ok) return { ...base, changedFiles: changed.files, fallbackReason: deletion.reason };
    const accountOwner = env.CI === "true" && env.CI_ACCOUNT_DELETION_CLIENT_OWNED === "1";
    const directFiles = [...new Set([...selection.tests, ...scanners])]
      .filter((file) => !accountOwner || !deletion.files.includes(file)).sort();
    return {
      ...base,
      effectiveLevel: "focused",
      changedFiles: changed.files,
      directFiles,
      excludeFiles: accountOwner ? [...deletion.files].sort() : [],
      accountDeletionClientOwner: accountOwner,
      noUnitImpact: directFiles.length === 0,
      sharded: directFiles.length >= DEV_PULL_REQUEST_SHARD_THRESHOLD,
    };
  }
  const risk = sourceRisk(repoRoot, unitFiles, requestedLevel);
  if (risk.reason) return { ...base, changedFiles: changed.files, fallbackReason: risk.reason };

  const directTests = [...new Set([
    ...unitFiles.filter(isVitestFile),
    // This contract reads and transpiles the workspace via fs, outside Vitest's import graph.
    ...(unitFiles.includes("components/agent/agent-chat-workspace.tsx")
      ? ["components/agent/__tests__/agent-chat-email-draft-layout.contract.test.ts"] : []),
    ...risk.directTests,
  ])].sort();
  const relatedFiles = unitFiles.filter(
    (file) => isRuntimeModule(file) || isRegisteredContractInput(file) || isTestFixtureInput(file),
  );
  if (requestedLevel === "focused" && relatedFiles.length === 0 && directTests.length === 0) {
    return { ...base, changedFiles: changed.files, fallbackReason: "no_related_test_inputs" };
  }

  const accountOwner = env.CI === "true" && env.CI_ACCOUNT_DELETION_CLIENT_OWNED === "1";
  const deletion = accountDeletionClientFiles(repoRoot);
  if (!deletion.ok) return { ...base, changedFiles: changed.files, fallbackReason: deletion.reason };
  const deletionSet = new Set(deletion.files);
  const changedTests = directTests.filter((file) => !accountOwner || !deletionSet.has(file));
  const alwaysRun = scanners.filter((file) => !accountOwner || !deletionSet.has(file));
  const excluded = accountOwner ? deletion.files : [];
  let coreFiles = [];

  if (requestedLevel === "release") {
    const core = coreTestFiles(repoRoot);
    if (!core.ok) return { ...base, changedFiles: changed.files, fallbackReason: core.reason };
    coreFiles = core.files.filter((file) => !accountOwner || !deletionSet.has(file));
    if (!accountOwner) {
      coreFiles = [...new Set([...coreFiles, ...deletion.files])].sort();
    }
    if (coreFiles.length === 0) {
      return { ...base, changedFiles: changed.files, fallbackReason: "empty_release_core" };
    }
  }

  const estimatedRelatedTests = risk.estimatedRelatedTests ?? 0;
  const estimatedTotalTests = estimatedRelatedTests + changedTests.length + coreFiles.length;
  const sharded = estimatedTotalTests >= 24;

  return {
    ...base,
    effectiveLevel: requestedLevel,
    changedFiles: changed.files,
    relatedFiles,
    directFiles: [...new Set([...changedTests, ...alwaysRun])].sort(),
    coreFiles,
    // Direct owners can be the only related tests. Let discovery see them,
    // then subtract the files Vitest actually ran in executePlan.
    excludeFiles: [...new Set(excluded)].sort(),
    accountDeletionClientOwner: accountOwner,
    noUnitImpact: requestedLevel === "focused" && relatedFiles.length === 0 && changedTests.length === 0 &&
      alwaysRun.length === 0 && accountOwner,
    estimatedRelatedTests,
    sharded,
  };
}

function readRelatedReport(reportPath, repoRoot = REPO_ROOT) {
  try {
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    if (!Array.isArray(report.testResults)) return null;
    const testFiles = new Set();
    for (const result of report.testResults) {
      if (typeof result.name !== "string") return null;
      const absolute = path.resolve(WEB_ROOT, result.name);
      const relative = path.relative(path.join(repoRoot, "hushh-webapp"), absolute).split(path.sep).join("/");
      if (!isVitestFile(relative)) return null;
      testFiles.add(relative);
    }
    return { hasTests: testFiles.size > 0, testFiles: [...testFiles] };
  } catch {
    return null;
  }
}

function runVitest(args, { cwd, env = process.env }) {
  return spawnSync("npm", args, { cwd, env, stdio: "inherit" });
}

function runFull({ maxWorkers, shard }) {
  const args = ["run", "test:ci", "--"];
  if (shard) args.push(`--shard=${shard}`);
  args.push(`--maxWorkers=${maxWorkers}`);
  return runVitest(args, { cwd: WEB_ROOT });
}

function executePlan(plan, {
  maxWorkers = "2",
  shard = "",
  runVitestCommand = runVitest,
  runFullSuite = runFull,
} = {}) {
  if (!/^[1-9][0-9]*$/.test(maxWorkers)) {
    console.error("HUSHH_WEB_TEST_MAX_WORKERS must be a positive integer.");
    return 2;
  }
  const validLevels = ["focused", "release", "diagnostic"];
  if (!plan || !validLevels.includes(plan.effectiveLevel) ||
      !["relatedFiles", "directFiles", "coreFiles", "excludeFiles"].every((field) => Array.isArray(plan[field]))) {
    console.error("Affected Vitest plan is invalid; running the full diagnostic suite.");
    const full = runFullSuite({ maxWorkers, shard: "" });
    return full.status ?? 1;
  }
  if (plan.effectiveLevel === "diagnostic") {
    if (plan.fallbackReason) {
      console.log(`Affected Vitest selection unavailable (${plan.fallbackReason}${plan.fallbackFile ? `: ${plan.fallbackFile}` : ""}); running the full diagnostic suite.`);
    } else {
      console.log("CI_VALIDATION_LEVEL=diagnostic; running the historical full Vitest suite.");
    }
    const result = runFullSuite({ maxWorkers, shard });
    return result.status ?? 1;
  }

  if (plan.effectiveLevel === "focused" && plan.noUnitImpact === true &&
      plan.relatedFiles.length === 0 && plan.directFiles.length === 0 && plan.coreFiles.length === 0) {
    console.log("No unit-runtime inputs changed; build and applicable runtime checks retain their owners.");
    return 0;
  }

  const shardMatch = /^([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(shard || "");
  const shardIndex = shardMatch ? Number(shardMatch[1]) : 1;
  const shardCount = shardMatch ? Number(shardMatch[2]) : 1;
  const shardedPlan = plan.sharded === true && shardCount > 1 && shardIndex <= shardCount;
  const shardRelated = shardedPlan && (plan.estimatedRelatedTests ?? 0) >= shardCount;

  const excludes = plan.excludeFiles.flatMap((file) => ["--exclude", `**/${file}`]);
  let relatedTestsRan = false;
  let relatedTestFiles = [];
  let failureStatus = 0;
  if (plan.relatedFiles.length > 0 && (!shardedPlan || shardRelated || shardIndex === 1)) {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "hushh-vitest-related-"));
    const reportPath = path.join(tempDir, "related.json");
    try {
      console.log(`Running ${plan.effectiveLevel} Vitest selection for ${plan.relatedFiles.length} changed file(s)${shardRelated ? ` [shard ${shard}]` : ""}.`);
      const result = runVitestCommand([
        "exec", "--", "vitest", "related", "--run", "--passWithNoTests",
        ...(shardRelated ? [`--shard=${shard}`] : []),
        `--maxWorkers=${maxWorkers}`, "--reporter=default", "--reporter=json",
        `--outputFile.json=${reportPath}`,
        ...excludes,
        ...plan.relatedFiles,
      ], { cwd: WEB_ROOT });
      // Continue after ordinary test failures so independently selected direct
      // and release-core cases still report. Infrastructure/interruptions stop.
      if (result.error || result.signal || ![0, 1].includes(result.status)) return result.status ?? 1;
      failureStatus = result.status;
      const report = readRelatedReport(reportPath);
      if (!report?.hasTests) {
        if (failureStatus) return failureStatus;
        console.log("Vitest related selected no test files; running the full diagnostic suite.");
        const full = runFullSuite({ maxWorkers, shard: shardRelated ? shard : "" });
        return full.status ?? 1;
      }

      relatedTestsRan = true;
      relatedTestFiles = report.testFiles;
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  } else if (shardedPlan && plan.relatedFiles.length > 0) {
    relatedTestsRan = true;
  }

  const allExplicitFiles = [...new Set([
    ...(plan.effectiveLevel === "release" ? plan.coreFiles : []),
    ...plan.directFiles,
  ])].sort();
  const explicitForShard = shardedPlan
    ? allExplicitFiles.filter((_, index) => (index % shardCount) + 1 === shardIndex)
    : allExplicitFiles;
  const selectedFiles = explicitForShard.filter((file) => !relatedTestFiles.includes(file));
  if (selectedFiles.length > 0) {
    if (plan.effectiveLevel === "release" && plan.coreFiles.length === 0) {
      console.log("Release core selection was empty; running the full diagnostic suite.");
      const full = runFullSuite({ maxWorkers, shard: shardedPlan ? shard : "" });
      return full.status ?? 1;
    }
    console.log(`Running ${selectedFiles.length} selected core or directly changed Vitest file(s)${shardedPlan ? ` [shard ${shard}]` : ""}.`);
    const result = runVitestCommand([
      "run", "test:ci", "--", `--maxWorkers=${maxWorkers}`, ...selectedFiles,
    ], { cwd: WEB_ROOT });
    return failureStatus || (result.status ?? 1);
  }
  if (relatedTestsRan || (shardedPlan && allExplicitFiles.length > 0)) return failureStatus;
  console.log("Affected Vitest selection was empty; running the full diagnostic suite.");
  const full = runFullSuite({ maxWorkers, shard: "" });
  return full.status ?? 1;
}

function unitShardMatrix(plan) {
  if (["focused", "release"].includes(plan?.effectiveLevel)) {
    return { shard: plan?.sharded === true ? ["1/3", "2/3", "3/3"] : ["1/1"] };
  }
  return { shard: ["1/3", "2/3", "3/3"] };
}

function main(argv) {
  const [command, planPath, ...options] = argv;
  if (command === "unit-matrix") {
    let plan;
    try {
      plan = buildPlan();
    } catch {
      console.error("Unit planning unavailable; retaining every diagnostic shard.");
    }
    process.stdout.write(`${JSON.stringify(unitShardMatrix(plan))}\n`);
    return 0;
  }
  if (command === "plan") {
    process.stdout.write(`${JSON.stringify(buildPlan())}\n`);
    return 0;
  }
  if (command === "run" && planPath) {
    let plan;
    try {
      plan = JSON.parse(readFileSync(planPath, "utf8"));
    } catch {
      console.error("Affected Vitest plan is missing or invalid; running the full diagnostic suite.");
      const fallback = runFull({ maxWorkers: process.env.HUSHH_WEB_TEST_MAX_WORKERS || "2", shard: "" });
      return fallback.status ?? 1;
    }
    const optionArgs = Object.fromEntries(options.map((arg) => arg.split("=", 2)));
    return executePlan(plan, {
      maxWorkers: optionArgs["--max-workers"] || process.env.HUSHH_WEB_TEST_MAX_WORKERS || "2",
      shard: optionArgs["--shard"] || process.env.WEB_FULL_SUITE_SHARD || "",
    });
  }
  console.error("Usage: affected-tests.mjs plan | unit-matrix | run <plan-file> [--max-workers=N] [--shard=I/T]");
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}

export {
  DEV_PULL_REQUEST_MAX_HOPS,
  DEV_PULL_REQUEST_SHARD_THRESHOLD,
  SCOPED_DOMAIN_SCANNERS,
  TRUE_REPO_WIDE_SCANNERS,
  accountDeletionClientFiles,
  buildPlan,
  coreTestFiles,
  dynamicImportRisk,
  executePlan,
  isSharedDependency,
  readRelatedReport,
  readChangedFiles,
  repoWideScanners,
  scriptTestFiles,
  unitShardMatrix,
};
