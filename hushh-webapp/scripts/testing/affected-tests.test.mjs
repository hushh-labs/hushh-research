// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hushh

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEV_PULL_REQUEST_MAX_HOPS,
  DEV_PULL_REQUEST_SHARD_THRESHOLD,
  SCOPED_DOMAIN_SCANNERS,
  TRUE_REPO_WIDE_SCANNERS,
  buildPlan,
  dynamicImportRisk,
  executePlan,
  repoWideScanners,
  unitShardMatrix,
} from "./affected-tests.mjs";
import { localOnlyWebTests, readLocalOnlyWebTests } from "./local-only-web-tests.mjs";

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const REPO_ROOT = path.resolve(WEB_ROOT, "..");
const DELETE_TEST = "__tests__/lib/flows/delete-account.test.ts";
const DIRECT_TEST = "__tests__/services/agent-chat-client.test.ts";

function buildImportGraphFixture(files, changedPaths, baseFiles, extraEnv = {}) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "hushh-import-graph-"));
  const repo = path.join(tmp, "repo");
  const bin = path.join(tmp, "bin");
  const originalPath = process.env.PATH;
  const fixtureFiles = {
    "hushh-webapp/tsconfig.json": JSON.stringify({
      compilerOptions: {
        allowJs: true,
        baseUrl: ".",
        module: "esnext",
        moduleResolution: "bundler",
        resolveJsonModule: true,
        paths: { "@/*": ["./*"] },
      },
    }),
    "hushh-webapp/lib/fixture.ts": "export {};\n",
    "scripts/ci/account-deletion-check.sh": "vitest run \\\n  __tests__/services/account-deletion.test.ts \\\n  --maxWorkers=2\n",
    ...files,
  };
  try {
    mkdirSync(bin);
    for (const [relativePath, contents] of Object.entries(fixtureFiles)) {
      const fullPath = path.join(repo, relativePath);
      mkdirSync(path.dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, contents);
    }
    writeFileSync(
      path.join(bin, "git"),
      `#!/usr/bin/env node\nconst originals = ${JSON.stringify(baseFiles || {})};\nif (process.argv[2] === 'show') { const name = process.argv[3].split(':').slice(1).join(':'); if (!(name in originals)) process.exit(1); process.stdout.write(originals[name]); } else process.stdout.write(${JSON.stringify(`${Object.keys(fixtureFiles).join("\0")}\0`)});\n`,
      { mode: 0o755 },
    );
    process.env.PATH = `${bin}${path.delimiter}${originalPath || ""}`;
    const plan = buildPlan({
      env: {
        CI_VALIDATION_LEVEL: "focused",
        CI_CHANGED_FILES: changedPaths.map((file) => `hushh-webapp/${file}`).join("\n"),
        ...(baseFiles ? { CI_IMPACT_BASE_SHA: "a".repeat(40) } : {}),
        ...extraEnv,
      },
      repoRoot: repo,
    });
    return plan;
  } finally {
    process.env.PATH = originalPath;
    rmSync(tmp, { recursive: true, force: true });
  }
}

test("shared UI documentation-only change avoids full units only with exact safe source proof", () => {
  const file = "components/app-ui/bottom-chrome-column.ts";
  const original = "/** The existing column. */\nexport const column = 'shared';\n";
  const updated = "/** Describe the conversation column. */\nexport const column = 'shared';\n";
  const base = { [`hushh-webapp/${file}`]: original };
  const plan = buildImportGraphFixture({ [`hushh-webapp/${file}`]: updated }, [file], base);
  assert.equal(plan.effectiveLevel, "focused");
  assert.equal(plan.noUnitImpact, true);
  for (const [source, proof] of [
    [updated.replace("'shared'", "'changed'"), base],
    [updated.replace("Describe", "@ts-check Describe"), base],
    [updated.replace("Describe the conversation column.", "#__PURE__"), base],
    [updated, undefined],
  ]) {
    const unsafe = buildImportGraphFixture({ [`hushh-webapp/${file}`]: source }, [file], proof);
    assert.equal(unsafe.effectiveLevel, "diagnostic");
    assert.equal(unsafe.fallbackReason, "shared_dependency");
  }
});

test("missing or unknown selection metadata keeps the diagnostic suite", () => {
  assert.equal(buildPlan({ env: { CI_VALIDATION_LEVEL: "focused" } }).effectiveLevel, "diagnostic");
  const plan = buildPlan({
    env: { CI_VALIDATION_LEVEL: "unrecognized", CI_CHANGED_FILES: `hushh-webapp/${DIRECT_TEST}` },
  });
  assert.equal(plan.effectiveLevel, "diagnostic");
  assert.equal(plan.fallbackReason, "unknown_validation_level");
});

test("committed test removal avoids full units but missing files and runtime deletions stay conservative", () => {
  const repo = mkdtempSync(path.join(os.tmpdir(), "hushh-deleted-test-"));
  const removed = "hushh-webapp/__tests__/removed.test.ts";
  const kept = "hushh-webapp/__tests__/kept.test.ts";
  const runtime = "hushh-webapp/lib/runtime.ts";
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: repo, env: environment, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  try {
    for (const file of [removed, kept, runtime, "scripts/ci/account-deletion-check.sh"]) {
      mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      writeFileSync(path.join(repo, file), file.endsWith(".sh")
        ? "vitest run \\\n  __tests__/kept.test.ts \\\n  --maxWorkers=2\n" : "export {};\n");
    }
    git("init", "-b", "main");
    git("config", "user.name", "Synthetic CI");
    git("config", "user.email", "ci@example.invalid");
    git("add", ".");
    git("commit", "-m", "fixture base");
    const base = git("rev-parse", "HEAD");
    const plan = (files, baseline = base) => buildPlan({ repoRoot: repo, env: {
      CI_VALIDATION_LEVEL: "focused", CI_CHANGED_FILES: files.join("\n"), CI_IMPACT_BASE_SHA: baseline,
    } });
    rmSync(path.join(repo, removed));
    assert.equal(plan([removed, kept]).fallbackReason, "missing_changed_test");
    git("add", "-u");
    git("commit", "-m", "remove presentation-only fixture");
    const selected = plan([removed, kept]);
    assert.equal(selected.effectiveLevel, "focused");
    assert.deepEqual(selected.directFiles, ["__tests__/kept.test.ts"]);
    assert.equal(plan([removed], "invalid").fallbackReason, "missing_changed_test");
    assert.equal(plan(["hushh-webapp/__tests__/never-existed.test.ts"]).fallbackReason, "missing_changed_test");
    git("rm", runtime);
    git("commit", "-m", "remove runtime fixture");
    assert.equal(plan([removed, kept, runtime]).fallbackReason, "missing_changed_source");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("release keeps the named account-deletion owner unless this attempt owns it separately", () => {
  const pathInRepo = `hushh-webapp/${DELETE_TEST}`;
  const baseEnv = { CI_VALIDATION_LEVEL: "release", CI_CHANGED_FILES: pathInRepo };
  const ordinary = buildPlan({ env: baseEnv });
  assert.ok(ordinary.coreFiles.includes(DELETE_TEST));
  assert.ok(ordinary.directFiles.includes(DELETE_TEST));
  assert.ok(!ordinary.excludeFiles.includes(DELETE_TEST));

  const untrustedOwnerFlag = buildPlan({
    env: { ...baseEnv, CI_ACCOUNT_DELETION_CLIENT_OWNED: "1" },
  });
  assert.equal(untrustedOwnerFlag.accountDeletionClientOwner, false);
  assert.ok(untrustedOwnerFlag.directFiles.includes(DELETE_TEST));

  const integrationOwned = buildPlan({
    env: { ...baseEnv, CI: "true", CI_ACCOUNT_DELETION_CLIENT_OWNED: "1" },
  });
  assert.equal(integrationOwned.accountDeletionClientOwner, true);
  assert.ok(integrationOwned.excludeFiles.includes(DELETE_TEST));
  assert.ok(!integrationOwned.coreFiles.includes(DELETE_TEST));
  assert.ok(!integrationOwned.directFiles.includes(DELETE_TEST));
});

test("focused related tests count as completed work when no direct tests remain", () => {
  const plan = {
    effectiveLevel: "focused",
    fallbackReason: null,
    relatedFiles: ["lib/services/agent-chat-client.ts"],
    directFiles: [],
    coreFiles: [],
    excludeFiles: [],
  };
  let commands = 0;
  let fullRuns = 0;
  const status = executePlan(plan, {
    runVitestCommand(args) {
      commands += 1;
      const reportPath = args.find((arg) => arg.startsWith("--outputFile.json=")).slice("--outputFile.json=".length);
      writeFileSync(reportPath, JSON.stringify({ testResults: [{ name: path.join(WEB_ROOT, DIRECT_TEST) }] }));
      return { status: 0 };
    },
    runFullSuite() {
      fullRuns += 1;
      return { status: 1 };
    },
  });
  assert.equal(status, 0);
  assert.equal(commands, 1);
  assert.equal(fullRuns, 0);
});

test("release deduplicates direct and core tests already selected by related imports", () => {
  const plan = {
    effectiveLevel: "release",
    fallbackReason: null,
    relatedFiles: ["lib/services/agent-chat-client.ts"],
    directFiles: [DIRECT_TEST],
    coreFiles: [DIRECT_TEST, DELETE_TEST],
    excludeFiles: [],
  };
  const explicitRuns = [];
  const status = executePlan(plan, {
    runVitestCommand(args) {
      if (args.includes("related")) {
        const reportPath = args.find((arg) => arg.startsWith("--outputFile.json=")).slice("--outputFile.json=".length);
        writeFileSync(reportPath, JSON.stringify({ testResults: [{ name: path.join(WEB_ROOT, DIRECT_TEST) }] }));
      } else {
        explicitRuns.push(args.slice(args.indexOf("--") + 1));
      }
      return { status: 0 };
    },
  });
  assert.equal(status, 0);
  assert.deepEqual(explicitRuns, [["--maxWorkers=2", DELETE_TEST]]);
});

test("empty related selection fails closed to the full diagnostic suite", () => {
  const plan = {
    effectiveLevel: "focused",
    fallbackReason: null,
    relatedFiles: ["lib/services/unknown-module.ts"],
    directFiles: [],
    coreFiles: [],
    excludeFiles: [],
  };
  let fullArgs;
  const status = executePlan(plan, {
    shard: "2/3",
    runVitestCommand(args) {
      const reportPath = args.find((arg) => arg.startsWith("--outputFile.json=")).slice("--outputFile.json=".length);
      writeFileSync(reportPath, JSON.stringify({ testResults: [] }));
      return { status: 0 };
    },
    runFullSuite(args) {
      fullArgs = args;
      return { status: 0 };
    },
  });
  assert.equal(status, 0);
  assert.deepEqual(fullArgs, { maxWorkers: "2", shard: "" });
});

test("affected shard exits before npm setup; diagnostic shard still reaches its owner", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "hushh-web-early-shard-"));
  try {
    const bin = path.join(tmp, "bin");
    mkdirSync(bin);
    // Give the fake installer a private package root even when the real
    // checkout borrows node_modules. Keep the selector and CI scripts real.
    writeFileSync(path.join(tmp, ".metadata_never_index"), "");
    const web = path.join(tmp, "hushh-webapp");
    mkdirSync(path.join(web, "scripts/testing"), { recursive: true });
    symlinkSync(path.join(REPO_ROOT, "scripts"), path.join(tmp, "scripts"), "junction");
    symlinkSync(path.join(WEB_ROOT, "scripts/architecture"), path.join(web, "scripts/architecture"), "junction");
    const selector = "scripts/testing/affected-tests.mjs";
    copyFileSync(path.join(WEB_ROOT, selector), path.join(web, selector));
    const localOnly = "scripts/testing/local-only-web-tests";
    copyFileSync(path.join(WEB_ROOT, `${localOnly}.mjs`), path.join(web, `${localOnly}.mjs`));
    writeFileSync(path.join(web, `${localOnly}.txt`), "");
    mkdirSync(path.dirname(path.join(web, DIRECT_TEST)), { recursive: true });
    writeFileSync(path.join(web, DIRECT_TEST), "export {};\n");
    writeFileSync(path.join(web, "tsconfig.json"), JSON.stringify({ files: [DIRECT_TEST] }));
    writeFileSync(path.join(web, "package-lock.json"), "{}");
    writeFileSync(path.join(web, "next.config.ts"), "");
    assert.equal(spawnSync("git", ["init", "--quiet", tmp]).status, 0);
    assert.equal(spawnSync("git", ["add", DIRECT_TEST], { cwd: web }).status, 0);
    const npmLog = path.join(tmp, "npm.log");
    writeFileSync(npmLog, "");
    writeFileSync(path.join(bin, "npm"), "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$NPM_TEST_LOG\"\nexit 0\n", { mode: 0o755 });
    const run = (level) => spawnSync("bash", ["scripts/ci/web-full-suite-check.sh"], {
      cwd: tmp,
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: "pull_request",
        HUSHH_WEB_TEST_MAX_WORKERS: "2",
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        NPM_TEST_LOG: npmLog,
        // This fixture proves install ownership, independent of its parent's
        // legitimate dependency reuse during a local core run.
        WEB_CI_DEPS_INSTALLED: "0",
        WEB_CI_CLEAN_INSTALL: "0",
        CI_VALIDATION_LEVEL: level,
        CI_CHANGED_FILES: `hushh-webapp/${DIRECT_TEST}`,
        CI_CHANGED_FILES_FILE: "",
        WEB_FULL_SUITE_SHARD: "2/3",
      },
      timeout: 15_000,
    });

    const focused = run("focused");
    assert.equal(focused.status, 0, focused.stderr);
    assert.match(focused.stdout, /shard 2\/3 is not scheduled/);
    assert.equal(readFileSync(npmLog, "utf8").trim(), "");

    const diagnostic = run("diagnostic");
    assert.equal(diagnostic.status, 0, diagnostic.stderr);
    const calls = readFileSync(npmLog, "utf8");
    assert.match(calls, /ci --prefer-offline/);
    assert.match(calls, /run test:ci -- --shard=2\/3 --maxWorkers=2/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("document CI modes install and check only their assigned browser", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "hushh-document-mode-"));
  try {
    const repo = path.join(tmp, "repo");
    const bin = path.join(tmp, "bin");
    const consentPython = path.join(repo, "consent-protocol/.venv/bin");
    mkdirSync(bin, { recursive: true });
    mkdirSync(path.join(repo, "scripts/ci"), { recursive: true });
    mkdirSync(path.join(repo, "hushh-webapp"), { recursive: true });
    mkdirSync(consentPython, { recursive: true });
    copyFileSync(path.join(REPO_ROOT, "scripts/ci/document-delivery-check.sh"), path.join(repo, "scripts/ci/document-delivery-check.sh"));

    const log = path.join(tmp, "commands.log");
    const stub = (name, body) => writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    stub("git", 'printf "%s\\n" "$DOCUMENT_TEST_ROOT"');
    stub("timeout", 'printf "timeout %s\\n" "$*" >> "$DOCUMENT_TEST_LOG"; exit 0');
    stub("npx", 'printf "npx %s\\n" "$*" >> "$DOCUMENT_TEST_LOG"; exit 0');
    stub("node", 'printf "node %s\\n" "$*" >> "$DOCUMENT_TEST_LOG"; exit 0');
    stub("sudo", 'exit 0');
    writeFileSync(path.join(consentPython, "python"), '#!/bin/sh\nprintf "python %s\\n" "$*" >> "$DOCUMENT_TEST_LOG"\nexit 0\n', { mode: 0o755 });

    const run = (mode, ci, osName) => {
      writeFileSync(log, "");
      const proc = spawnSync("bash", [path.join(repo, "scripts/ci/document-delivery-check.sh"), mode], {
        cwd: repo,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}${path.delimiter}${process.env.PATH}`,
          DOCUMENT_TEST_ROOT: repo,
          DOCUMENT_TEST_LOG: log,
          CI: ci,
          RUNNER_OS: osName,
        },
        timeout: 15_000,
      });
      assert.equal(proc.status, 0, proc.stderr);
      return readFileSync(log, "utf8");
    };

    const linux = run("--ci-linux-document", "true", "Linux");
    assert.match(linux, /npx playwright install --with-deps chromium\n/);
    assert.match(linux, /; chromium\n/);
    assert.doesNotMatch(linux, /install --with-deps[^\n]*webkit|; chromium webkit\n/);
    assert.match(linux, /python .*test_account_phone_browser\.py -k not webkit/);

    const mac = run("--ci-macos-webkit", "true", "macOS");
    assert.doesNotMatch(mac, /npx .*playwright install/);
    assert.match(mac, /; webkit\n/);
    assert.doesNotMatch(mac, /; chromium webkit\n/);
    assert.match(mac, /python .*test_account_phone_browser\.py -k webkit/);

    const local = run("all", "", "");
    assert.doesNotMatch(local, /npx .*playwright install/);
    assert.match(local, /; chromium webkit\n/);
    assert.match(local, /python .*test_account_phone_browser.py/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});


test("review receipts do not expand a directly changed unit test into diagnostics", () => {
  const plan = buildPlan({ env: { CI_VALIDATION_LEVEL: "focused", CI_CHANGED_FILES:
    `hushh-webapp/${DIRECT_TEST}\nhushh-webapp/contracts/ui-review/back/review.json` } });
  assert.equal(plan.effectiveLevel, "focused", plan.fallbackReason);
  assert.deepEqual(plan.directFiles, [...repoWideScanners(REPO_ROOT), DIRECT_TEST].sort());
});

test("backend-only release still runs its named frontend core", () => {
  const plan = buildPlan({ env: { CI_VALIDATION_LEVEL: "release", CI_CHANGED_FILES:
    "consent-protocol/api/routes/health.py" } });
  assert.equal(plan.effectiveLevel, "release");
  assert.ok(plan.coreFiles.length > 0);
  assert.equal(plan.noUnitImpact, false);
});

test("presentation-only changes retain their browser owner without a full unit sweep", () => {
  const plan = buildPlan({ env: { CI_VALIDATION_LEVEL: "focused", CI_CHANGED_FILES:
    "hushh-webapp/components/agent/chat.module.css" } });
  assert.equal(plan.effectiveLevel, "focused");
  let full = 0;
  const ran = [];
  assert.equal(executePlan(plan, {
    runVitestCommand(args) { ran.push(...args.filter((arg) => arg.includes("__tests__/"))); return { status: 0 }; },
    runFullSuite() { full += 1; return { status: 1 }; },
  }), 0);
  assert.equal(full, 0);
  assert.deepEqual(ran, repoWideScanners(REPO_ROOT));
});

test("known native and browser harness inputs stay with their other owner", () => {
  const plan = buildPlan({ env: {
    CI_VALIDATION_LEVEL: "focused",
    CI_CHANGED_FILES: [
      "hushh-webapp/ios/App/AppTests/NativeSupportTests.swift",
      "hushh-webapp/ios/App/AppTests/AccountFlowTests.swift",
      "hushh-webapp/android/app/src/main/java/com/hussh/app/plugins/HushhAuth/DeletionPhoneProof.kt",
      "hushh-webapp/android/app/src/main/java/com/hussh/app/plugins/HushhAuth/HushhAuthPlugin.java",
      "hushh-webapp/scripts/testing/phone-conflict-flow.mjs",
      "hushh-webapp/scripts/testing/affected-tests.mjs",
      "hushh-webapp/scripts/testing/affected-tests.test.mjs",
      "hushh-webapp/scripts/architecture/verify-design-system.mjs",
      "hushh-webapp/scripts/architecture/verify-render-performance.mjs",
      "hushh-webapp/scripts/design/verify-apple-hierarchy.mjs",
      "hushh-webapp/scripts/architecture/ui-review-receipts.mjs",
      "hushh-webapp/scripts/architecture/verify-ui-contracts.mjs",
      "hushh-webapp/scripts/architecture/back-navigation.test.mjs",
      "hushh-webapp/scripts/voice/search-contracts.test.mjs",
      "hushh-webapp/scripts/voice/sync-search-contracts.mjs",
    ].join("\n"),
  } });
  assert.equal(plan.effectiveLevel, "focused");
  assert.equal(plan.noUnitImpact, true);
  assert.deepEqual(plan.relatedFiles, []);
  assert.deepEqual(plan.directFiles, []);
});

test("registered generated contracts feed Vitest related selection", () => {
  const contracts = [
    `app/register-phone/${["page.voice", "-action-contract.json"].join("")}`,
    `contracts/kai/${["kai-action-gateway", ".vnext.json"].join("")}`,
    `contracts/kai/${["one-capability-graph", ".v1.json"].join("")}`,
    ["frontend-native-surface-map", ".generated.json"].join(""),
    `lib/navigation/${["app-route-layout", ".contract.json"].join("")}`,
  ];
  const plan = buildImportGraphFixture(
    Object.fromEntries(contracts.map((file) => [`hushh-webapp/${file}`, "{}\n"])),
    contracts,
  );
  assert.equal(plan.effectiveLevel, "focused", plan.fallbackReason);
  assert.equal(plan.fallbackReason, null);
  assert.deepEqual(plan.relatedFiles, contracts.sort());
  assert.deepEqual(plan.directFiles, []);
});

test("AST import graph ignores comments and E2E-only dynamic fixtures", () => {
  const changed = "app/register-phone/page.tsx";
  const plan = buildImportGraphFixture({
    "hushh-webapp/app/register-phone/page.tsx": "export const page = true;\n",
    "hushh-webapp/components/finance/finance-flow.tsx": "// Handle re-import (upload new statement)\nexport {};\n",
    "hushh-webapp/e2e/layout.spec.ts": "export const load = () => import(path.join(root, 'tailwindcss'));\n",
  }, [changed]);
  assert.equal(plan.effectiveLevel, "focused");
  assert.equal(plan.fallbackReason, null);
  assert.deepEqual(plan.relatedFiles, [changed]);
});

test("workspace history contract runs directly alongside related tests only for its workspace", () => {
  const workspace = "components/agent/agent-chat-workspace.tsx";
  const contract = "components/agent/__tests__/agent-chat-email-draft-layout.contract.test.ts";
  const files = {
    [`hushh-webapp/${workspace}`]: "export const history = true;\n",
    [`hushh-webapp/${contract}`]: `import { readFileSync } from "node:fs"; readFileSync("${workspace}", "utf8");\n`,
  };
  for (const changed of [[workspace], [workspace, contract]]) {
    const plan = buildImportGraphFixture(files, changed);
    assert.equal(plan.effectiveLevel, "focused", plan.fallbackReason);
    assert.deepEqual(plan.relatedFiles, [workspace]);
    assert.deepEqual(plan.directFiles, [contract]);
  }
  const unrelated = buildImportGraphFixture(files, ["lib/fixture.ts"]);
  assert.equal(unrelated.effectiveLevel, "focused", unrelated.fallbackReason);
  assert.deepEqual(unrelated.relatedFiles, ["lib/fixture.ts"]);
  assert.deepEqual(unrelated.directFiles, []);
});

test("computed unit-test imports select the importer when they resolve to changed input", () => {
  const contract = `contracts/kai/${["one-capability-graph", ".v1.json"].join("")}`;
  const testFile = "__tests__/contracts/graph-loader.test.ts";
  const plan = buildImportGraphFixture({
    [`hushh-webapp/${contract}`]: "{}\n",
    [`hushh-webapp/${testFile}`]:
      `const MODULE_PATH = "@/${contract}"; await import(MODULE_PATH);\n`,
  }, [contract]);
  assert.equal(plan.effectiveLevel, "focused");
  assert.equal(plan.fallbackReason, null);
  assert.deepEqual(plan.directFiles, [testFile]);
});

test("unit-only computed-import helpers select every whole Vitest owner", () => {
  const cases = [
    ["hushh-webapp/e2e/unit-helper.ts", "../e2e/unit-helper"],
    ["scripts/ci/unit-helper.ts", "../../scripts/ci/unit-helper"],
  ];
  for (const [helper, specifier] of cases) {
    const owners = ["__tests__/unit-a.test.ts", "__tests__/unit-b.test.ts"];
    const plan = buildImportGraphFixture({
      "hushh-webapp/lib/changed.ts": "export const changed = true;\n",
      ...Object.fromEntries(owners.map((owner) => [
        `hushh-webapp/${owner}`,
        `import { load } from "${specifier}"; void load;\n`,
      ])),
      [helper]: "export const load = (target: string) => import(target);\n",
    }, ["lib/changed.ts"]);
    assert.equal(plan.effectiveLevel, "focused", helper);
    assert.equal(plan.fallbackReason, null, helper);
    assert.deepEqual(plan.directFiles, owners, helper);
  }
});

test("literal CommonJS require and proven createRequire aliases follow local modules", () => {
  const owner = "__tests__/require-owners.test.ts";
  const cases = [
    ["scripts/ci/require-helper.cjs", `module.exports = require("../../hushh-webapp/lib/changed");\n`, "../../scripts/ci/require-helper.cjs"],
    [
      "scripts/ci/create-require-helper.mjs",
      'import { createRequire } from "node:module"; const requireWeb = createRequire(import.meta.url); export const load = () => requireWeb("../../hushh-webapp/lib/changed");\n',
      "../../scripts/ci/create-require-helper.mjs",
    ],
    [
      "scripts/ci/aliased-create-require-helper.mjs",
      'import { createRequire as makeRequire } from "node:module"; const requireWeb = makeRequire(import.meta.url); export const load = () => requireWeb("../../hushh-webapp/lib/changed");\n',
      "../../scripts/ci/aliased-create-require-helper.mjs",
    ],
  ];
  for (const [helper, contents, specifier] of cases) {
    const plan = buildImportGraphFixture({
      "hushh-webapp/lib/changed.js": "export const changed = true;\n",
      [`hushh-webapp/${owner}`]: `import helper from "${specifier}"; void helper;\n`,
      [helper]: contents,
    }, ["lib/changed.js"]);
    assert.equal(plan.effectiveLevel, "focused", helper);
    assert.equal(plan.fallbackReason, null, helper);
    assert.deepEqual(plan.directFiles, [owner], `${helper}: ${JSON.stringify(plan)}`);
  }
});

test("unresolved CommonJS and unproved createRequire calls retain their unit owners", () => {
  const owner = "__tests__/computed-require.test.ts";
  const cases = [
    ["scripts/ci/computed-require.cjs", "module.exports = (target) => require(target);\n"],
    [
      "scripts/ci/custom-base-require.mjs",
      'import { createRequire } from "node:module"; const requireWeb = createRequire(new URL("./package.json", import.meta.url)); export const load = () => requireWeb("./changed");\n',
    ],
    [
      "scripts/ci/namespace-create-require.mjs",
      'import * as nodeModule from "node:module"; const requireWeb = nodeModule.createRequire(import.meta.url); export const load = () => requireWeb("./changed");\n',
    ],
    [
      "scripts/ci/aliased-factory-require.mjs",
      'import { createRequire } from "node:module"; const makeRequire = createRequire; const requireWeb = makeRequire(import.meta.url); export const load = () => requireWeb("./changed");\n',
    ],
  ];
  for (const [helper, contents] of cases) {
    const plan = buildImportGraphFixture({
      "hushh-webapp/lib/changed.ts": "export const changed = true;\n",
      [`hushh-webapp/${owner}`]: `import helper from "../../${helper}"; void helper;\n`,
      [helper]: contents,
    }, ["lib/changed.ts"]);
    assert.equal(plan.effectiveLevel, "focused", helper);
    assert.equal(plan.fallbackReason, null, helper);
    assert.deepEqual(plan.directFiles, [owner], helper);
  }
});

test("a CommonJS helper with a computed require stays diagnostic if runtime also imports it", () => {
  const plan = buildImportGraphFixture({
    "hushh-webapp/lib/changed.ts": "export const changed = true;\n",
    "hushh-webapp/__tests__/unit.test.ts": 'import load from "../../scripts/ci/computed-require.cjs"; void load;\n',
    "hushh-webapp/components/runtime.ts": 'import load from "../../scripts/ci/computed-require.cjs"; void load;\n',
    "scripts/ci/computed-require.cjs": "module.exports = (target) => require(target);\n",
  }, ["lib/changed.ts"]);
  assert.equal(plan.effectiveLevel, "diagnostic");
  assert.equal(plan.fallbackReason, "computed_dynamic_import_dependency");
});

test("require aliases select whole unit owners but remain diagnostic when runtime-reachable", () => {
  const helper = "scripts/ci/loader-alias.cjs";
  const owner = "__tests__/loader-alias.test.ts";
  const files = {
    "hushh-webapp/lib/changed.js": "export const changed = true;\n",
    [`hushh-webapp/${owner}`]: 'import load from "../../scripts/ci/loader-alias.cjs"; void load;\n',
    [helper]: "const req = require; const req2 = req; const { resolve } = req2; module.exports = (target) => req2(target);\n",
  };
  const unitOnly = buildImportGraphFixture(files, ["lib/changed.js"]);
  assert.equal(unitOnly.effectiveLevel, "focused");
  assert.equal(unitOnly.fallbackReason, null);
  assert.deepEqual(unitOnly.directFiles, [owner]);

  const runtimeReachable = buildImportGraphFixture({
    ...files,
    "hushh-webapp/components/runtime.ts": 'import load from "../../scripts/ci/loader-alias.cjs"; void load;\n',
  }, ["lib/changed.js"]);
  assert.equal(runtimeReachable.effectiveLevel, "diagnostic");
  assert.equal(runtimeReachable.fallbackReason, "computed_dynamic_import_dependency");
});

test("a computed-import helper reachable from runtime still selects diagnostics", () => {
  const plan = buildImportGraphFixture({
    "hushh-webapp/lib/changed.ts": "export const changed = true;\n",
    "hushh-webapp/__tests__/unit.test.ts": 'import { load } from "../../scripts/ci/unit-helper"; void load;\n',
    "hushh-webapp/components/runtime.ts": 'import { load } from "../../scripts/ci/unit-helper"; void load;\n',
    "scripts/ci/unit-helper.ts": "export const load = (target: string) => import(target);\n",
  }, ["lib/changed.ts"]);
  assert.equal(plan.effectiveLevel, "diagnostic");
  assert.equal(plan.fallbackReason, "computed_dynamic_import_dependency");
});

test("shadowed unit imports select their whole owner and runtime imports remain conservative", () => {
  const shadowed = buildImportGraphFixture({
    "hushh-webapp/lib/changed.ts": "export const changed = true;\n",
    "hushh-webapp/lib/other.ts": "export const other = true;\n",
    "hushh-webapp/__tests__/shadowed.test.ts":
      'const MODULE_PATH = "@/lib/other"; function load(MODULE_PATH: string) { return import(MODULE_PATH); }\n',
  }, ["lib/changed.ts"]);
  assert.equal(shadowed.effectiveLevel, "focused");
  assert.equal(shadowed.fallbackReason, null);
  assert.deepEqual(shadowed.directFiles, ["__tests__/shadowed.test.ts"]);

  const runtime = buildImportGraphFixture({
    "hushh-webapp/lib/changed.ts": "export const changed = true;\n",
    "hushh-webapp/components/runtime-loader.ts":
      'const MODULE_PATH = "@/lib/changed"; export const load = () => import(MODULE_PATH);\n',
  }, ["lib/changed.ts"]);
  assert.equal(runtime.effectiveLevel, "diagnostic");
  assert.equal(runtime.fallbackReason, "dynamic_import_dependency");

  const cjsRuntime = buildImportGraphFixture({
    "hushh-webapp/lib/changed.js": "export const changed = true;\n",
    "hushh-webapp/components/runtime-loader.cjs": "module.exports = (target) => require(target);\n",
  }, ["lib/changed.js"]);
  assert.equal(cjsRuntime.effectiveLevel, "diagnostic");
  assert.equal(cjsRuntime.fallbackReason, "computed_dynamic_import_dependency");
});

test("changed JSON test fixtures retain their importing tests without diagnostic expansion", () => {
  const fixture = "__tests__/fixtures/calendar-chat-controlled-results.json";
  const owner = "__tests__/components/calendar-chat-controlled-flow.test.tsx";
  const plan = buildImportGraphFixture({
    [`hushh-webapp/${fixture}`]: '{"status":"review_required"}\n',
    [`hushh-webapp/${owner}`]: 'import result from "../fixtures/calendar-chat-controlled-results.json"; void result;\n',
  }, [fixture]);
  assert.equal(plan.effectiveLevel, "focused");
  assert.equal(plan.fallbackReason, null);
  assert.deepEqual(plan.relatedFiles, [fixture]);
  assert.equal(plan.noUnitImpact, false);

  const missing = buildImportGraphFixture({}, [fixture]);
  assert.equal(missing.effectiveLevel, "diagnostic");
  assert.equal(missing.fallbackReason, "missing_changed_source");
});

test("nested fixtures and component voice contracts remain related-test inputs", () => {
  const paths = [
    "__tests__/components/profile/mocks.tsx",
    "components/one-voice/panel.voice-action-contract.json",
  ];
  const plan = buildImportGraphFixture({
    [`hushh-webapp/${paths[0]}`]: "export const person = {};\n",
    [`hushh-webapp/${paths[1]}`]: "{}\n",
    "hushh-webapp/__tests__/components/profile.test.tsx":
      'import { person } from "./profile/mocks"; void person;\n',
  }, paths);
  assert.equal(plan.effectiveLevel, "focused");
  assert.deepEqual(plan.relatedFiles, paths);
  assert.equal(plan.noUnitImpact, false);
});

test("other-owner inputs do not hide changed unit tests or unknown runtime JSON", () => {
  const registered = `contracts/kai/${["kai-action-gateway", ".vnext.json"].join("")}`;
  const mixed = buildImportGraphFixture({
    [`hushh-webapp/${DIRECT_TEST}`]: "import { expect, test } from 'vitest'; test('selected', () => expect(true).toBe(true));\n",
    [`hushh-webapp/${registered}`]: "{}\n",
    "hushh-webapp/app/one/setup/finance/import/page.voice-action-contract.json": "{}\n",
    "hushh-webapp/cache-coherence-screen-manifest.generated.json": "{}\n",
    "hushh-webapp/contracts/kai/one-route-orchestration-index.v1.json": "{}\n",
  }, [
    "ios/App/AppTests/NativeSupportTests.swift",
    "ios/App/AppTests/AccountFlowTests.swift",
    "android/app/src/main/java/com/hussh/app/plugins/HushhAuth/DeletionPhoneProof.kt",
    "android/app/src/main/java/com/hussh/app/plugins/HushhAuth/HushhAuthPlugin.java",
    "scripts/testing/phone-conflict-flow.mjs",
    "scripts/testing/affected-tests.mjs",
    "scripts/testing/affected-tests.test.mjs",
    registered,
    "app/one/setup/finance/import/page.voice-action-contract.json",
    "cache-coherence-screen-manifest.generated.json",
    "contracts/kai/one-route-orchestration-index.v1.json",
    DIRECT_TEST,
  ]);
  assert.equal(mixed.effectiveLevel, "focused");
  assert.deepEqual(mixed.directFiles, [DIRECT_TEST]);
  assert.deepEqual(mixed.relatedFiles, [
    "app/one/setup/finance/import/page.voice-action-contract.json",
    "cache-coherence-screen-manifest.generated.json",
    registered,
    "contracts/kai/one-route-orchestration-index.v1.json",
  ]);

  for (const path of [
    "hushh-webapp/lib/vault/passkey-domain-aliases.json",
    "hushh-webapp/lib/unregistered-runtime.json",
    "hushh-webapp/lib/unregistered-runtime.kt",
  ]) {
    const unknown = buildPlan({ env: {
      CI_VALIDATION_LEVEL: "focused",
      CI_CHANGED_FILES: path,
    } });
    assert.equal(unknown.effectiveLevel, "diagnostic", path);
    assert.equal(unknown.fallbackReason, "unknown_changed_file_type", path);
  }
});

test("dynamic import scanning retains a finite 128 MiB fail-closed limit", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "hushh-dynamic-import-limit-"));
  const repo = path.join(tmp, "repo");
  const source = path.join(repo, "hushh-webapp/lib/large-source.ts");
  const bin = path.join(tmp, "bin");
  const originalPath = process.env.PATH;
  try {
    mkdirSync(path.dirname(source), { recursive: true });
    mkdirSync(path.dirname(path.join(repo, "hushh-webapp/tsconfig.json")), { recursive: true });
    mkdirSync(bin);
    writeFileSync(path.join(repo, "hushh-webapp/tsconfig.json"), JSON.stringify({ compilerOptions: { moduleResolution: "bundler" } }));
    writeFileSync(source, "");
    truncateSync(source, 128 * 1024 * 1024 + 1);
    writeFileSync(
      path.join(bin, "git"),
      "#!/usr/bin/env node\nprocess.stdout.write('hushh-webapp/lib/large-source.ts\\0');\n",
      { mode: 0o755 },
    );
    process.env.PATH = `${bin}${path.delimiter}${originalPath || ""}`;
    assert.equal(
      dynamicImportRisk(repo, ["lib/large-source.ts"]).reason,
      "import_scan_limit_exceeded",
    );
  } finally {
    process.env.PATH = originalPath;
    rmSync(tmp, { recursive: true, force: true });
  }
});


test("styling-only changes run only the repo-wide scanners while runtime modules remain selected", () => {
  const style = buildPlan({ env: { CI_VALIDATION_LEVEL: "focused", CI_CHANGED_FILES: "hushh-webapp/app/globals.css" } });
  assert.equal(style.effectiveLevel, "focused");
  assert.equal(style.noUnitImpact, false);
  assert.deepEqual(style.relatedFiles, []);
  assert.deepEqual(style.directFiles, repoWideScanners(REPO_ROOT));
  assert.equal(style.fallbackReason, null);
});


test("resolved runtime dynamic imports select their test owners without a full suite", () => {
  const plan = buildImportGraphFixture({
    "hushh-webapp/lib/changed.ts": "export const changed = true;\n",
    "hushh-webapp/components/runtime-loader.ts":
      'const MODULE_PATH = "@/lib/changed"; export const load = () => import(MODULE_PATH);\n',
    "hushh-webapp/__tests__/loader.test.ts":
      'import { load } from "@/components/runtime-loader"; export { load };\n',
  }, ["lib/changed.ts"]);
  assert.equal(plan.effectiveLevel, "focused");
  assert.equal(plan.fallbackReason, null);
  assert.deepEqual(plan.directFiles, ["__tests__/loader.test.ts"]);
});

test("ordinary related failures still run independent direct cases and remain failed", () => {
  const plan = { effectiveLevel: "release", relatedFiles: ["lib/fixture.ts"],
    directFiles: [DELETE_TEST], coreFiles: [DELETE_TEST], excludeFiles: [] };
  const calls = [];
  const status = executePlan(plan, {
    runVitestCommand(args) {
      calls.push(args);
      if (args.includes("related")) {
        const output = args.find(a => a.startsWith("--outputFile.json=")).slice("--outputFile.json=".length);
        writeFileSync(output, JSON.stringify({ testResults: [{ name: path.join(WEB_ROOT, DIRECT_TEST) }] }));
        return { status: 1 };
      }
      return { status: 0 };
    },
    runFullSuite() { throw Error("Must not repeat the full suite after a known test failure"); },
  });
  assert.equal(status, 1);
  assert.equal(calls.length, 2);
  for (const exit of [null, 124, 130, 137, 143]) {
    let runs = 0;
    const interrupted = executePlan(plan, { runVitestCommand() { runs++; return { status: exit }; } });
    assert.notEqual(interrupted, 0);
    assert.equal(runs, 1);
  }
});


test("unit concurrency preserves focused ownership and complete diagnostic fallback", () => {
  for (const level of ["focused", "release"]) {
    assert.deepEqual(unitShardMatrix({ effectiveLevel: level }), { shard: ["1/1"] });
    assert.deepEqual(unitShardMatrix({ effectiveLevel: level, sharded: true }), { shard: ["1/3", "2/3", "3/3"] });
  }
  for (const plan of [undefined, null, {}, { effectiveLevel: "diagnostic" }, { effectiveLevel: "unknown" }]) {
    assert.deepEqual(unitShardMatrix(plan), { shard: ["1/3", "2/3", "3/3"] });
  }
  const result = spawnSync(process.execPath,
    [path.join(WEB_ROOT, "scripts/testing/affected-tests.mjs"), "unit-matrix"],
    { encoding: "utf8", env: { ...process.env, CI_VALIDATION_LEVEL: "unknown" } });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { shard: ["1/3", "2/3", "3/3"] });
});

test("broad focused and release selections shard related and explicit files across 1/3..3/3", () => {
  const coreFiles = Array.from({ length: 6 }, (_, i) => `__tests__/core-${i + 1}.test.ts`);
  const plan = {
    effectiveLevel: "release",
    sharded: true,
    estimatedRelatedTests: 30,
    relatedFiles: ["lib/services/agent-chat-client.ts"],
    directFiles: [DIRECT_TEST],
    coreFiles,
    excludeFiles: [],
  };
  const relatedShards = [];
  const explicitExecuted = [];
  for (const shard of ["1/3", "2/3", "3/3"]) {
    const status = executePlan(plan, {
      shard,
      runVitestCommand(args) {
        if (args.includes("related")) {
          const flag = args.find((arg) => arg.startsWith("--shard="));
          relatedShards.push(flag);
          const reportPath = args.find((arg) => arg.startsWith("--outputFile.json=")).slice("--outputFile.json=".length);
          writeFileSync(reportPath, JSON.stringify({
            testResults: [{ name: path.join(WEB_ROOT, shard === "1/3" ? DIRECT_TEST : "__tests__/other.test.ts") }],
          }));
        } else {
          explicitExecuted.push(...args.slice(args.indexOf("--") + 1).filter((arg) => !arg.startsWith("--")));
        }
        return { status: 0 };
      },
    });
    assert.equal(status, 0);
  }
  assert.deepEqual(relatedShards, ["--shard=1/3", "--shard=2/3", "--shard=3/3"]);
  // Every core file ran on its owning shard without duplication; DIRECT_TEST
  // was deduplicated if owned by shard 1/3 or executed on its owning shard.
  for (const core of coreFiles) {
    assert.equal(explicitExecuted.filter((file) => file === core).length, 1);
  }
});

const DEV_PULL_REQUEST = { CI_UNIT_SELECTION: "dev-pull-request" };

test("every frontend change keeps true repo-wide scanners while dev PRs scope domain scanners", () => {
  const wideScanners = repoWideScanners(REPO_ROOT);
  assert.equal(TRUE_REPO_WIDE_SCANNERS.length, 9);
  assert.equal(SCOPED_DOMAIN_SCANNERS.size, 20);
  assert.equal(wideScanners.length, 29);

  for (const extraEnv of [{}, DEV_PULL_REQUEST]) {
    for (const file of ["lib/theme/accent.ts", "app/globals.css", DIRECT_TEST]) {
      const plan = buildPlan({ env: {
        CI_VALIDATION_LEVEL: "focused", CI_CHANGED_FILES: `hushh-webapp/${file}`, ...extraEnv,
      } });
      // A diagnostic plan runs every test, so nothing can drop out of it.
      if (plan.effectiveLevel === "diagnostic") continue;
      for (const scanner of TRUE_REPO_WIDE_SCANNERS) {
        assert.ok(plan.directFiles.includes(scanner), `${file} dropped ${scanner}`);
      }
      if (!extraEnv.CI_UNIT_SELECTION) {
        // Wide mode (uat/main/owner-route PRs) keeps every scanner, including domain scanners.
        for (const scanner of wideScanners) {
          assert.ok(plan.directFiles.includes(scanner), `wide mode dropped ${scanner} for ${file}`);
        }
      }
    }
  }

  // Ordinary dev PRs skip unrelated domain scanners and include matching ones.
  const accentDevPlan = buildPlan({ env: {
    CI_VALIDATION_LEVEL: "focused",
    CI_CHANGED_FILES: "hushh-webapp/lib/theme/accent.ts",
    ...DEV_PULL_REQUEST,
  } });
  assert.equal(accentDevPlan.effectiveLevel, "focused", accentDevPlan.fallbackReason);
  for (const unrelated of [
    "__tests__/api/backend-origin-routing.test.ts",
    "__tests__/components/direct-messages-type-classes.contract.test.ts",
    "__tests__/components/mail-corners.contract.test.ts",
    "__tests__/components/mail-send-label.contract.test.ts",
    "__tests__/components/ambient-chrome-tabs.contract.test.ts",
    "__tests__/services/cache-hit-rate-contract.test.ts",
    "__tests__/native/css-modules-pure.contract.test.ts",
  ]) {
    assert.ok(!accentDevPlan.directFiles.includes(unrelated), `unrelated domain scanner ${unrelated} ran for accent.ts`);
  }

  const scopedPairs = [
    ["components/gmail/mail-composer.tsx", ["__tests__/components/mail-corners.contract.test.ts", "__tests__/components/mail-send-label.contract.test.ts"]],
    ["app/globals.css", ["__tests__/components/ambient-chrome-tabs.contract.test.ts", "__tests__/native/css-modules-pure.contract.test.ts"]],
    ["lib/services/cache-service.ts", ["__tests__/services/cache-hit-rate-contract.test.ts"]],
    ["app/api/_utils/backend.ts", ["__tests__/api/backend-origin-routing.test.ts"]],
  ];
  for (const [changed, expected] of scopedPairs) {
    const selected = repoWideScanners(REPO_ROOT, { changedFiles: [changed] });
    for (const scanner of expected) {
      assert.ok(selected.includes(scanner), `${changed} failed to select scoped scanner ${scanner}`);
    }
  }
});

test("dev pull requests bound import-graph traversal to two hops while keeping pure barrels transparent", () => {
  assert.equal(DEV_PULL_REQUEST_MAX_HOPS, 2);
  assert.equal(DEV_PULL_REQUEST_SHARD_THRESHOLD, 150);

  const files = {
    "hushh-webapp/lib/leaf.ts": "export const leaf = 1;\n",
    "hushh-webapp/lib/barrel.ts": 'export { leaf } from "./leaf";\n',
    "hushh-webapp/lib/mid.ts": 'import { leaf } from "./leaf"; export const mid = leaf + 1;\n',
    "hushh-webapp/lib/mid-barrel.ts": 'import { leaf } from "./barrel"; export const midBarrel = leaf + 1;\n',
    "hushh-webapp/lib/outer.ts": 'import { mid } from "./mid"; export const outer = mid + 1;\n',
    "hushh-webapp/__tests__/hop1.test.ts": 'import { leaf } from "@/lib/leaf"; void leaf;\n',
    "hushh-webapp/__tests__/hop2.test.ts": 'import { mid } from "@/lib/mid"; void mid;\n',
    "hushh-webapp/__tests__/hop2-barrel.test.ts": 'import { midBarrel } from "@/lib/mid-barrel"; void midBarrel;\n',
    "hushh-webapp/__tests__/hop3.test.ts": 'import { outer } from "@/lib/outer"; void outer;\n',
  };
  const devPlan = buildImportGraphFixture(files, ["lib/leaf.ts"], undefined, {
    GITHUB_EVENT_NAME: "pull_request",
    ...DEV_PULL_REQUEST,
  });
  assert.equal(devPlan.effectiveLevel, "focused", devPlan.fallbackReason);
  assert.deepEqual(devPlan.directFiles, [
    "__tests__/hop1.test.ts",
    "__tests__/hop2-barrel.test.ts",
    "__tests__/hop2.test.ts",
  ]);
  assert.equal(devPlan.sharded, false);

  // Wide mode (uat/main PRs) retains Vitest related full transitive discovery.
  const widePlan = buildImportGraphFixture(files, ["lib/leaf.ts"], undefined, {
    GITHUB_EVENT_NAME: "pull_request",
    CI_UNIT_SELECTION: "wide",
  });
  assert.equal(widePlan.effectiveLevel, "focused", widePlan.fallbackReason);
  assert.deepEqual(widePlan.relatedFiles, ["lib/leaf.ts"]);
});

test("dev pull request sharding stays single-runner below 150 files and fans out at 150+", () => {
  const makeFixture = (testCount) => {
    const files = { "hushh-webapp/lib/shared-leaf.ts": "export const value = 1;\n" };
    for (let i = 0; i < testCount; i += 1) {
      files[`hushh-webapp/__tests__/t-${String(i).padStart(3, "0")}.test.ts`] =
        'import { value } from "@/lib/shared-leaf"; void value;\n';
    }
    return buildImportGraphFixture(files, ["lib/shared-leaf.ts"], undefined, {
      GITHUB_EVENT_NAME: "pull_request",
      ...DEV_PULL_REQUEST,
    });
  };

  const single = makeFixture(DEV_PULL_REQUEST_SHARD_THRESHOLD - 1);
  assert.equal(single.effectiveLevel, "focused", single.fallbackReason);
  assert.equal(single.directFiles.length, DEV_PULL_REQUEST_SHARD_THRESHOLD - 1);
  assert.equal(single.sharded, false);
  assert.deepEqual(unitShardMatrix(single), { shard: ["1/1"] });

  const sharded = makeFixture(DEV_PULL_REQUEST_SHARD_THRESHOLD);
  assert.equal(sharded.effectiveLevel, "focused", sharded.fallbackReason);
  assert.equal(sharded.directFiles.length, DEV_PULL_REQUEST_SHARD_THRESHOLD);
  assert.equal(sharded.sharded, true);
  assert.deepEqual(unitShardMatrix(sharded), { shard: ["1/3", "2/3", "3/3"] });
});

test("every merge_group on dev, uat, and main runs the 100% full un-trimmed Vitest matrix", () => {
  const leafChange = "hushh-webapp/lib/theme/accent.ts";
  for (const branch of ["dev", "uat", "main", "uat-isolated", "integration/pr-train"]) {
    for (const unitSelection of ["wide", "dev-pull-request", ""]) {
      for (const level of ["focused", "release"]) {
        const plan = buildPlan({
          env: {
            GITHUB_EVENT_NAME: "merge_group",
            GITHUB_BASE_REF: branch,
            CI_VALIDATION_LEVEL: level,
            ...(unitSelection ? { CI_UNIT_SELECTION: unitSelection } : {}),
            CI_CHANGED_FILES: leafChange,
          },
        });
        assert.equal(plan.effectiveLevel, "diagnostic", `${branch}/${unitSelection}/${level}`);
        assert.equal(plan.fallbackReason, "merge_group_full_suite", `${branch}/${unitSelection}/${level}`);
        assert.deepEqual(unitShardMatrix(plan), { shard: ["1/3", "2/3", "3/3"] });

        let fullCalls = 0;
        let targetedCalls = 0;
        const status = executePlan(plan, {
          shard: "1/3",
          runVitestCommand() {
            targetedCalls += 1;
            return { status: 1 };
          },
          runFullSuite(args) {
            fullCalls += 1;
            assert.deepEqual(args, { maxWorkers: "2", shard: "1/3" });
            return { status: 0 };
          },
        });
        assert.equal(status, 0);
        assert.equal(fullCalls, 1);
        assert.equal(targetedCalls, 0);
      }
    }
  }

  // Non-PR events (such as workflow_dispatch) must never use dev-pull-request narrowing either.
  const dispatchPlan = buildPlan({
    env: {
      GITHUB_EVENT_NAME: "workflow_dispatch",
      CI_VALIDATION_LEVEL: "focused",
      CI_UNIT_SELECTION: "dev-pull-request",
      CI_CHANGED_FILES: "hushh-webapp/components/app-ui/top-shell-tabs.tsx",
    },
  });
  assert.equal(dispatchPlan.effectiveLevel, "diagnostic");
  assert.equal(dispatchPlan.fallbackReason, "shared_dependency");
});

test("a new test that lists a directory becomes a scanner without registration", () => {
  const scanner = "__tests__/new-scanner.test.ts";
  const plan = buildImportGraphFixture({
    "hushh-webapp/lib/changed.ts": "export const value = 1;\n",
    [`hushh-webapp/${scanner}`]: "import { readdirSync } from \"node:fs\";\nreaddirSync(\"app\");\n",
  }, ["lib/changed.ts"], undefined, DEV_PULL_REQUEST);
  assert.deepEqual(plan.directFiles, [scanner]);
});

test("only a dev pull request narrows a shared component to its import closure", () => {
  const changed = { CI_VALIDATION_LEVEL: "focused", CI_CHANGED_FILES: "hushh-webapp/components/app-ui/top-shell-tabs.tsx" };
  for (const selection of [undefined, "wide", "unexpected"]) {
    const plan = buildPlan({ env: { ...changed, ...(selection ? { CI_UNIT_SELECTION: selection } : {}) } });
    assert.equal(plan.fallbackReason, "shared_dependency", selection);
  }
  const plan = buildPlan({ env: { ...changed, ...DEV_PULL_REQUEST } });
  assert.equal(plan.effectiveLevel, "focused", plan.fallbackReason);
  assert.ok(plan.directFiles.length > repoWideScanners(REPO_ROOT).length);
  assert.ok(plan.directFiles.length < 400, `${plan.directFiles.length} tests selected`);
  const release = buildPlan({ env: { ...changed, ...DEV_PULL_REQUEST, CI_VALIDATION_LEVEL: "release" } });
  assert.equal(release.fallbackReason, "shared_dependency");
});

test("a dev pull request follows what each test executes, replaces or reads", () => {
  const test = (name) => `__tests__/${name}.test.ts`;
  const files = {
    "hushh-webapp/lib/deep.ts": "export const deep = 1;\n",
    "hushh-webapp/lib/service.ts": "export { deep } from \"./deep\";\n",
    "hushh-webapp/lib/lazy.ts": "export const load = () => import(\"./service\");\n",
    [`hushh-webapp/${test("imports")}`]: "import \"@/lib/service\";\n",
    [`hushh-webapp/${test("dynamic")}`]: "import \"@/lib/lazy\";\n",
    [`hushh-webapp/${test("replaced")}`]:
      "import { vi } from \"vitest\";\nvi.mock(\"@/lib/service\", () => ({}));\nimport \"@/lib/lazy\";\n",
    [`hushh-webapp/${test("partial")}`]:
      "import { vi } from \"vitest\";\nvi.mock(\"@/lib/service\", async (original) => ({ ...(await original()) }));\nimport \"@/lib/lazy\";\n",
    [`hushh-webapp/${test("actual")}`]:
      "import { vi } from \"vitest\";\nvi.mock(\"@/lib/service\", () => vi.importActual(\"@/lib/service\"));\n",
    [`hushh-webapp/${test("automatic")}`]:
      "import { vi } from \"vitest\";\nvi.mock(\"@/lib/service\");\nimport \"@/lib/service\";\n",
    [`hushh-webapp/${test("reads")}`]:
      "import { readFileSync } from \"node:fs\";\nimport path from \"node:path\";\nreadFileSync(path.join(\"lib\", \"deep.ts\"));\n",
    [`hushh-webapp/${test("unrelated")}`]: "export {};\n",
  };
  const plan = buildImportGraphFixture(files, ["lib/deep.ts"], undefined, DEV_PULL_REQUEST);
  assert.equal(plan.effectiveLevel, "focused", plan.fallbackReason);
  assert.deepEqual(plan.directFiles, ["actual", "automatic", "dynamic", "imports", "partial", "reads"].map(test));
});

test("a dev pull request still runs everything for global or unowned inputs", () => {
  const files = {
    "hushh-webapp/package-lock.json": "{}\n",
    "hushh-webapp/vitest.config.ts": "export default {};\n",
    "hushh-webapp/__tests__/setup.ts": "export {};\n",
    "hushh-webapp/lib/unread.json": "{}\n",
    "hushh-webapp/unknown.config.ts": "export {};\n",
    "hushh-webapp/public/picture.png": "",
    "hushh-webapp/components/look/look.module.css": "",
    "hushh-webapp/app/look/page.voice-action-contract.json": "{}\n",
    "hushh-webapp/__tests__/named.test.ts":
      "import { readFileSync } from \"node:fs\";\nreadFileSync(\"public/named.json\");\n",
    "hushh-webapp/public/named.json": "{}\n",
  };
  const select = (file) => buildImportGraphFixture(files, [file], undefined, DEV_PULL_REQUEST);
  for (const file of ["package-lock.json", "vitest.config.ts", "__tests__/setup.ts"]) {
    assert.equal(select(file).fallbackReason, "global_test_input", file);
  }
  for (const file of ["lib/unread.json", "unknown.config.ts"]) {
    assert.equal(select(file).fallbackReason, "unowned_changed_file", file);
    assert.equal(select(file).fallbackFile, file);
  }
  assert.equal(select("lib/absent.ts").fallbackReason, "missing_changed_source");
  for (const file of ["public/picture.png", "components/look/look.module.css", "app/look/page.voice-action-contract.json"]) {
    assert.equal(select(file).noUnitImpact, true, file);
  }
  assert.deepEqual(select("public/named.json").directFiles, ["__tests__/named.test.ts"]);
});

test("the local-only list names real files exactly once and applies to hosted runs only", () => {
  const files = readLocalOnlyWebTests();
  assert.ok(files.length > 0);
  assert.deepEqual(localOnlyWebTests({ CI_VALIDATION_LEVEL: "focused" }), files);
  assert.deepEqual(localOnlyWebTests({ CI_VALIDATION_LEVEL: "release" }), files);
  assert.deepEqual(localOnlyWebTests({}), []);
  assert.deepEqual(localOnlyWebTests({ CI_VALIDATION_LEVEL: "diagnostic" }), []);
  for (const line of ["__tests__/a.test.ts", "__tests__/*.test.ts\twhy", "../a.test.ts/\twhy",
    "__tests__/a.test.ts\twhy\n__tests__/a.test.ts\twhy"]) {
    assert.throws(() => readLocalOnlyWebTests(line, () => true));
  }
  assert.throws(() => readLocalOnlyWebTests("__tests__/gone.test.ts\twhy", () => false), /does not exist/);
});
