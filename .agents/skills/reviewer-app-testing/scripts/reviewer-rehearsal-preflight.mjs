import { resolveReviewerAuthMode } from "../../../../hushh-webapp/lib/testing/reviewer-authentication-policy.mjs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(__dirname, "../../../..");

function configuredValue(value) {
  const trimmed = String(value || "").trim();
  return !trimmed || /replace_with_|placeholder|your_[a-z0-9_]+_here/i.test(trimmed)
    ? ""
    : trimmed;
}

function secretManagerValue(project, secret) {
  return execFileSync(
    "gcloud",
    ["secrets", "versions", "access", "latest", `--secret=${secret}`, `--project=${project}`],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

// Load the second account the same way as the first: a complete process pair
// wins, then the selected Secret Manager project, then ignored env files.
// Values stay in this process and are never printed or written.
export function loadReviewerCounterpart({
  identityModule, envFiles, primaryUid, secretProject = "", readSecret = secretManagerValue,
}) {
  const uid = configuredValue(process.env.REVIEWER_COUNTERPART_UID);
  const passphrase = configuredValue(process.env.REVIEWER_COUNTERPART_VAULT_PASSPHRASE);
  if (Boolean(uid) !== Boolean(passphrase)) {
    throw new Error("The second reviewer account needs both UID and passphrase; refusing to mix accounts.");
  }
  if (!uid && secretProject) {
    process.env.REVIEWER_COUNTERPART_UID = readSecret(secretProject, "REVIEWER_COUNTERPART_UID");
    process.env.REVIEWER_COUNTERPART_VAULT_PASSPHRASE = readSecret(
      secretProject, "REVIEWER_COUNTERPART_VAULT_PASSPHRASE",
    );
  }
  const counterpart = identityModule.resolveReviewerCounterpartIdentity({ envFiles, required: true });
  if (counterpart.reviewerUid === primaryUid) {
    throw new Error("The two reviewer accounts must be different.");
  }
  return counterpart;
}

async function loadIdentityModule(repoRoot) {
  return import(
    pathToFileURL(
      path.join(repoRoot, "hushh-webapp", "scripts/testing/reviewer-test-identity.mjs"),
    ).href,
  );
}

function normalizedOrigin(value) {
  return String(value || "https://uat.one.hushh.ai").replace(/\/$/, "");
}

function isLocalOrigin(appOrigin) {
  const host = new URL(appOrigin).hostname;
  return host === "localhost" || host === "127.0.0.1";
}

export async function prepareReviewerRehearsal({
  appOrigin = normalizedOrigin(process.env.REVIEWER_APP_ORIGIN),
  repoRoot = defaultRepoRoot,
  secretProject = configuredValue(process.env.REVIEWER_SECRET_PROJECT),
  counterpart = process.env.REVIEWER_COUNTERPART_REQUIRED === "true",
} = {}) {
  const identityModule = await loadIdentityModule(repoRoot);
  const authMode = resolveReviewerAuthMode(process.env.REVIEWER_AUTH_MODE);
  if (authMode === "operator_issued_token") {
    const origin = new URL(appOrigin);
    if (origin.protocol !== "https:" || origin.origin !== appOrigin || !configuredValue(process.env.REVIEWER_UID)) {
      throw new Error("Operator reviewer admission requires exact HTTPS origin and canonical UID.");
    }
    identityModule.resolveReviewerTestIdentity({ envFiles: [] });
    createRequire(path.join(repoRoot, "hushh-webapp", "package.json")).resolve("playwright");
    return { appOrigin, identitySource: "operator_issued_memory_token", authMode,
      mutationPolicy: process.env.REVIEWER_ALLOW_SHARED_MUTATIONS === "true" ? "explicit_mutation_authorized" : "read_only" };
  }
  if (authMode === "human_authenticated") {
    if (!configuredValue(process.env.REVIEWER_UID) ||
        new URL(appOrigin).protocol !== "https:" || new URL(appOrigin).origin !== appOrigin) {
      throw new Error("Human reviewer admission requires an explicit canonical UID and exact HTTPS origin.");
    }
    identityModule.resolveReviewerTestIdentity({ envFiles: [], requireVaultPassphrase: false });
    createRequire(path.join(repoRoot, "hushh-webapp", "package.json")).resolve("playwright");
    return { appOrigin, identitySource: "configured_uid_human_authentication", authMode,
      mutationPolicy: process.env.REVIEWER_ALLOW_SHARED_MUTATIONS === "true" ? "explicit_mutation_authorized" : "read_only" };
  }
  const identityOptions = {
    envFiles: identityModule.defaultReviewerIdentityEnvFiles({
      repoRoot,
      webDir: path.join(repoRoot, "hushh-webapp"),
    }),
  };
  let identitySource = "configured_env";

  const configuredIdentity = identityModule.resolveReviewerTestIdentity({
    ...identityOptions,
    required: false,
  });
  // An explicitly selected Secret Manager project is the environment's
  // current reviewer pair. Ignored local overlays can outlive a rotation and
  // otherwise pass preflight while the browser receives a different UID from
  // the backend. Preserve a complete, explicit process-level pair for
  // deliberate counterpart runs; never write either secret to disk.
  const explicitUid = configuredValue(process.env.REVIEWER_UID);
  const explicitPassphrase = configuredValue(process.env.REVIEWER_VAULT_PASSPHRASE);
  if (secretProject && Boolean(explicitUid) !== Boolean(explicitPassphrase)) {
    throw new Error("A process-level reviewer override requires both UID and passphrase; refusing to mix reviewer identities.");
  }
  if (secretProject && !explicitUid && !explicitPassphrase) {
    process.env.REVIEWER_UID = secretManagerValue(secretProject, "REVIEWER_UID");
    process.env.REVIEWER_VAULT_PASSPHRASE = secretManagerValue(
      secretProject,
      "REVIEWER_VAULT_PASSPHRASE",
    );
    identitySource = "secret_manager_memory";
  } else if (!configuredIdentity.reviewerUid || !configuredIdentity.reviewerVaultPassphrase) {
    if (!secretProject) {
      throw new Error(
        "Canonical reviewer identity is unavailable. Set REVIEWER_SECRET_PROJECT to the approved environment project; do not copy reviewer secrets into a command or file.",
      );
    }
    if (!configuredIdentity.reviewerUid) {
      process.env.REVIEWER_UID = secretManagerValue(secretProject, "REVIEWER_UID");
    }
    if (!configuredIdentity.reviewerVaultPassphrase) {
      process.env.REVIEWER_VAULT_PASSPHRASE = secretManagerValue(
        secretProject,
        "REVIEWER_VAULT_PASSPHRASE",
      );
    }
    identitySource = configuredIdentity.reviewerUid
      ? "configured_uid_secret_manager_passphrase_memory"
      : "secret_manager_memory";
  }

  const identity = identityModule.resolveReviewerTestIdentity(identityOptions);
  if (!configuredValue(identity.reviewerUid) || !configuredValue(identity.reviewerVaultPassphrase)) {
    throw new Error("Canonical reviewer identity did not resolve to usable values.");
  }
  if (counterpart) {
    loadReviewerCounterpart({
      identityModule, envFiles: identityOptions.envFiles, primaryUid: identity.reviewerUid, secretProject,
    });
  }

  const response = await fetch(`${appOrigin}/api/app-config/review-mode`, {
    headers: { Accept: "application/json", "Cache-Control": "no-store" },
  });
  if (!response.ok) {
    throw new Error(`Reviewer review-mode preflight returned HTTP ${response.status}.`);
  }
  const payload = await response.json().catch(() => null);
  if (!payload || payload.enabled !== true) {
    const localInstruction = isLocalOrigin(appOrigin)
      ? " Run bash scripts/env/reviewer_mode.sh enable, restart the backend, then rerun preflight."
      : " Verify the approved environment's review-mode contract before retrying.";
    throw new Error(`Reviewer review-mode is not enabled for ${appOrigin}.${localInstruction}`);
  }

  createRequire(path.join(repoRoot, "hushh-webapp", "package.json")).resolve("playwright");
  return {
    appOrigin,
    identitySource,
    accounts: counterpart ? 2 : 1,
    mutationPolicy:
      process.env.REVIEWER_ALLOW_SHARED_MUTATIONS === "true"
        ? "explicit_mutation_authorized"
        : "read_only",
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--help")) {
    process.stdout.write(
      "Reviewer rehearsal preflight. Set REVIEWER_SECRET_PROJECT for memory-only Secret Manager identity resolution.\n",
    );
  } else {
    const result = await prepareReviewerRehearsal();
    process.stdout.write(
      `[reviewer-app-testing] PREFLIGHT PASS origin=${new URL(result.appOrigin).host} identity=${result.identitySource} accounts=${result.accounts ?? 1} mutation_policy=${result.mutationPolicy}\n`,
    );
  }
}
