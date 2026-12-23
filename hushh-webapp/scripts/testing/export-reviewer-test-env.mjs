#!/usr/bin/env node

import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  defaultReviewerIdentityEnvFiles,
  resolveReviewerTestIdentity,
  resolveTestSurfaceIdentity,
} from "./reviewer-test-identity.mjs";

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const repoRoot = path.resolve(webDir, "..");

// `--surface <name>` (or `--surface=<name>`) exports the account that test
// surface is signed into (HUSHH_TEST_SURFACE_<NAME>_*), else the reviewer.
function readSurfaceArgument(argv) {
  if (argv.length === 0) return "";
  const [flag, value] = argv;
  if (argv.length === 1 && flag.startsWith("--surface=")) return flag.slice("--surface=".length);
  if (argv.length === 2 && flag === "--surface" && value) return value;
  throw new Error("usage: export-reviewer-test-env.mjs [--surface <name>]");
}

const surface = readSurfaceArgument(process.argv.slice(2));
const envFiles = defaultReviewerIdentityEnvFiles({ repoRoot, webDir });
const identity = surface
  ? resolveTestSurfaceIdentity({ surface, envFiles })
  : resolveReviewerTestIdentity({ envFiles });

// The UI tests already read these names, so a surface run needs no test change.
const assignments = {
  REVIEWER_UID: identity.reviewerUid,
  NEXT_PUBLIC_REVIEWER_UID: identity.reviewerUid,
  NEXT_PUBLIC_KAI_TEST_USER_ID: identity.reviewerUid,
  REVIEWER_VAULT_PASSPHRASE: identity.reviewerVaultPassphrase,
  HUSHH_UI_TEST_REVIEWER_UID: identity.reviewerUid,
  HUSHH_UI_TEST_REVIEWER_VAULT_PASSPHRASE: identity.reviewerVaultPassphrase,
};
if (surface) {
  Object.assign(assignments, {
    HUSHH_UI_TEST_SURFACE: identity.surface,
    HUSHH_UI_TEST_SURFACE_ENV: identity.environment,
    HUSHH_UI_TEST_SURFACE_DEVICE: identity.device,
    HUSHH_UI_TEST_SURFACE_ORIGIN: identity.origin,
  });
  if (identity.email) {
    assignments.HUSHH_UI_TEST_REVIEWER_EMAIL = identity.email;
  }
}

// This output is a private shell pipe, never a diagnostic. JSON double quotes
// still execute shell substitutions; POSIX single quoting preserves literals.
const shellLiteral = (value) => `'${value.replaceAll("'", "'\"'\"'")}'`;
for (const [key, value] of Object.entries(assignments)) {
  process.stdout.write(`export ${key}=${shellLiteral(value)}\n`);
}
