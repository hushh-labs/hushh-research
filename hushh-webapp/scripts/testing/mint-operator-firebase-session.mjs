#!/usr/bin/env node

/**
 * Local non-production Firebase ADC custom-token bootstrap helper.
 *
 * Strictly allowlists non-production Firebase projects only:
 *   - dev -> hushh-pda-dev
 *   - uat -> hushh-pda-uat
 *
 * Production (prod / production / hushh-pda) and any non-allowlisted project or
 * cross-project service account are refused fail-closed before any ADC call or
 * network request is attempted.
 *
 * Uses local Application Default Credentials (`gcloud auth application-default
 * print-access-token`) plus IAM Credentials `signJwt` and optional Identity
 * Toolkit REST account lookup / custom-token exchange. Tokens, API keys, and
 * passphrases are kept strictly in process memory, never written to disk, and
 * never printed to stdout or stderr by the CLI.
 *
 * Usage:
 *   node scripts/testing/mint-operator-firebase-session.mjs --surface IPHONE --env uat --dry-run
 *   node scripts/testing/mint-operator-firebase-session.mjs --account counterpart --env dev --dry-run
 *   node scripts/testing/mint-operator-firebase-session.mjs --surface BROWSER --env uat
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  defaultReviewerIdentityEnvFiles,
  parseEnvFile,
  resolveOperatorCounterpartIdentity,
  resolveReviewerTestIdentity,
  resolveTestSurfaceIdentity,
  sanitizeConfiguredValue,
} from "./reviewer-test-identity.mjs";

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const repoRoot = path.resolve(webDir, "..");

export const NON_PROD_FIREBASE_TARGETS = Object.freeze({
  dev: Object.freeze({
    env: "dev",
    projectId: "hushh-pda-dev",
    defaultSignerServiceAccount: "firebase-adminsdk-fbsvc@hushh-pda-dev.iam.gserviceaccount.com",
  }),
  uat: Object.freeze({
    env: "uat",
    projectId: "hushh-pda-uat",
    defaultSignerServiceAccount: "firebase-adminsdk-fbsvc@hushh-pda-uat.iam.gserviceaccount.com",
  }),
});

export const ALLOWED_NON_PROD_ENVS = Object.freeze(["dev", "uat"]);
export const ALLOWED_NON_PROD_PROJECTS = Object.freeze(["hushh-pda-dev", "hushh-pda-uat"]);
export const FORBIDDEN_PROD_PROJECT_ID = "hushh-pda";

const IDENTITY_TOOLKIT_AUDIENCE =
  "https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit";
const IAM_CREDENTIALS_BASE = "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts";
const IDENTITY_TOOLKIT_BASE = "https://identitytoolkit.googleapis.com/v1";

const UID_PATTERN = /^[^\s'"`\\$]{1,128}$/;
const EMAIL_PATTERN = /^[^\s'"`\\$@]{1,64}@[^\s'"`\\$@]{1,189}\.[^\s'"`\\$@]{2,63}$/;
const SERVICE_ACCOUNT_PATTERN = /^([A-Za-z0-9._-]+)@([a-z0-9-]+)\.iam\.gserviceaccount\.com$/;
const ALLOWED_ACCOUNTS = Object.freeze(["primary", "counterpart"]);

/**
 * Enforce strict fail-closed non-production Firebase target boundaries.
 * Refuses production (`prod`, `production`, `hushh-pda`), unknown environments,
 * non-allowlisted projects, cross-environment project overrides, and any signer
 * service account outside the resolved non-production project.
 */
export function assertNonProdFirebaseTarget({
  env,
  projectId = "",
  signerServiceAccount = "",
} = {}) {
  const normalizedEnv = String(env || "").trim().toLowerCase();
  if (!normalizedEnv) {
    throw new Error(
      `Refused: missing target environment. Specify --env with one of ${ALLOWED_NON_PROD_ENVS.join(", ")}.`
    );
  }
  if (
    normalizedEnv === "prod" ||
    normalizedEnv === "production" ||
    normalizedEnv === FORBIDDEN_PROD_PROJECT_ID
  ) {
    throw new Error(
      `Refused: production target "${normalizedEnv}" is forbidden. Only non-prod targets dev (hushh-pda-dev) and uat (hushh-pda-uat) are allowed.`
    );
  }

  const target = NON_PROD_FIREBASE_TARGETS[normalizedEnv];
  if (!target) {
    throw new Error(
      `Refused: unsupported target environment "${normalizedEnv}". Only ${ALLOWED_NON_PROD_ENVS.join(", ")} are allowed.`
    );
  }

  const normalizedProject = String(projectId || "").trim();
  if (normalizedProject) {
    if (normalizedProject === FORBIDDEN_PROD_PROJECT_ID) {
      throw new Error(
        `Refused: production Firebase project "${FORBIDDEN_PROD_PROJECT_ID}" is forbidden. Only ${ALLOWED_NON_PROD_PROJECTS.join(", ")} are allowed.`
      );
    }
    if (!ALLOWED_NON_PROD_PROJECTS.includes(normalizedProject)) {
      throw new Error(
        `Refused: Firebase project "${normalizedProject}" is not in the non-prod allowlist (${ALLOWED_NON_PROD_PROJECTS.join(", ")}).`
      );
    }
    if (normalizedProject !== target.projectId) {
      throw new Error(
        `Refused: Firebase project "${normalizedProject}" does not match target environment "${target.env}" (expected "${target.projectId}").`
      );
    }
  }

  const resolvedProjectId = normalizedProject || target.projectId;
  const resolvedSigner = String(signerServiceAccount || "").trim() || target.defaultSignerServiceAccount;
  const saMatch = SERVICE_ACCOUNT_PATTERN.exec(resolvedSigner);
  if (!saMatch) {
    throw new Error(
      "Refused: signer service account must be a valid Google Cloud service account email."
    );
  }
  const signerProject = saMatch[2];
  if (signerProject === FORBIDDEN_PROD_PROJECT_ID || signerProject !== resolvedProjectId) {
    throw new Error(
      `Refused: signer service account project "${signerProject}" is forbidden for target project "${resolvedProjectId}".`
    );
  }

  return {
    env: target.env,
    projectId: resolvedProjectId,
    signerServiceAccount: resolvedSigner,
  };
}

function assertValidSubject({ uid, email }) {
  const cleanUid = String(uid || "").trim();
  if (!cleanUid || !UID_PATTERN.test(cleanUid)) {
    throw new Error("Refused: resolved subject UID must be a non-empty single account id without spaces or quotes.");
  }
  const cleanEmail = String(email || "").trim();
  if (cleanEmail && (cleanEmail.length > 254 || !EMAIL_PATTERN.test(cleanEmail))) {
    throw new Error("Refused: resolved subject email must be a valid email address without spaces or quotes.");
  }
  return { uid: cleanUid, email: cleanEmail };
}

/**
 * Resolve the target non-prod Firebase project and operator/reviewer subject
 * from either `--surface <IPHONE|ANDROID|SIMULATOR|BROWSER>` or
 * `--account <primary|counterpart>`.
 */
export function resolveBootstrapTarget({
  surface = "",
  account = "",
  env = "",
  projectId = "",
  signerServiceAccount = "",
  envFiles = defaultReviewerIdentityEnvFiles({ repoRoot, webDir }),
} = {}) {
  const cleanSurface = String(surface || "").trim();
  const cleanAccount = String(account || "").trim().toLowerCase();

  if (cleanSurface && cleanAccount) {
    throw new Error("Specify either --surface or --account, not both.");
  }
  if (!cleanSurface && !cleanAccount) {
    throw new Error("Specify --surface <IPHONE|ANDROID|SIMULATOR|BROWSER> or --account <primary|counterpart>.");
  }

  let subjectType = "";
  let resolvedSurface = "";
  let resolvedAccount = "";
  let surfaceEnv = "";
  let rawUid = "";
  let rawEmail = "";

  if (cleanSurface) {
    const resolved = resolveTestSurfaceIdentity({
      surface: cleanSurface,
      envFiles,
      requireVaultPassphrase: false,
    });
    subjectType = "surface";
    resolvedSurface = resolved.surface;
    surfaceEnv = String(resolved.environment || "").trim().toLowerCase();
    rawUid = resolved.reviewerUid;
    rawEmail = resolved.email || "";

    if (surfaceEnv === "prod" || surfaceEnv === "production") {
      throw new Error(
        `Refused: surface ${resolvedSurface} is configured for production (${surfaceEnv}); non-prod session bootstrap is forbidden.`
      );
    }
    if (env) {
      assertNonProdFirebaseTarget({ env, projectId });
    }
    if (env && surfaceEnv && String(env).trim().toLowerCase() !== surfaceEnv) {
      throw new Error(
        `Refused: surface ${resolvedSurface} is configured for environment "${surfaceEnv}", which conflicts with --env "${String(env).trim().toLowerCase()}".`
      );
    }
  } else {
    if (!ALLOWED_ACCOUNTS.includes(cleanAccount)) {
      throw new Error(
        `Unsupported --account "${cleanAccount}"; expected one of ${ALLOWED_ACCOUNTS.join(", ")}.`
      );
    }
    subjectType = "account";
    resolvedAccount = cleanAccount;
    if (cleanAccount === "primary") {
      const resolved = resolveReviewerTestIdentity({
        envFiles,
        required: true,
        requireVaultPassphrase: false,
      });
      rawUid = resolved.reviewerUid;
    } else {
      const resolved = resolveOperatorCounterpartIdentity({
        envFiles,
        required: true,
        requireVaultPassphrase: false,
      });
      rawUid = resolved.reviewerUid;
      rawEmail = resolved.email || "";
    }
  }

  const effectiveEnv = String(env || surfaceEnv).trim().toLowerCase();
  const target = assertNonProdFirebaseTarget({
    env: effectiveEnv,
    projectId,
    signerServiceAccount:
      signerServiceAccount || sanitizeConfiguredValue(process.env.HUSHH_OPERATOR_FIREBASE_SIGNER_SA),
  });
  const subject = assertValidSubject({ uid: rawUid, email: rawEmail });

  return {
    ...target,
    subjectType,
    surface: resolvedSurface,
    account: resolvedAccount,
    uid: subject.uid,
    email: subject.email,
  };
}

export function resolveGcloudBinary({ env = process.env, existsSyncImpl = fs.existsSync } = {}) {
  const explicit = sanitizeConfiguredValue(env.GCLOUD_BIN);
  if (explicit) return explicit;
  const home = env.HOME || os.homedir();
  const candidates = [
    path.join(home, "google-cloud-sdk", "bin", "gcloud"),
    "/opt/homebrew/share/google-cloud-sdk/bin/gcloud",
    "/opt/homebrew/bin/gcloud",
    "/usr/local/bin/gcloud",
  ];
  for (const candidate of candidates) {
    if (existsSyncImpl(candidate)) return candidate;
  }
  return "gcloud";
}

/**
 * Read a short-lived local ADC access token into process memory only.
 * Never logs the token or echoes gcloud stderr that could contain sensitive data.
 */
export function readAdcAccessToken({
  execFileSyncImpl = execFileSync,
  env = process.env,
  existsSyncImpl = fs.existsSync,
} = {}) {
  const gcloud = resolveGcloudBinary({ env, existsSyncImpl });
  let raw = "";
  try {
    raw = execFileSyncImpl(gcloud, ["auth", "application-default", "print-access-token"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 20_000,
    });
  } catch {
    throw new Error(
      "Local Google Cloud ADC token lookup failed. Refresh ADC with: gcloud auth application-default login"
    );
  }
  const token = String(raw || "").trim();
  if (!token || /\s/.test(token)) {
    throw new Error(
      "Local Google Cloud ADC returned an empty or malformed token. Refresh ADC with: gcloud auth application-default login"
    );
  }
  return token;
}

/**
 * Verify that the target UID exists in the allowlisted non-prod Firebase
 * project and matches any configured surface/account email.
 */
export async function lookupFirebaseAccount({
  env,
  projectId,
  uid,
  email = "",
  accessToken,
  fetchImpl = fetch,
}) {
  const target = assertNonProdFirebaseTarget({ env, projectId });
  const subject = assertValidSubject({ uid, email });
  if (!accessToken) {
    throw new Error("Missing ADC access token for Firebase account lookup.");
  }

  const url = `${IDENTITY_TOOLKIT_BASE}/projects/${encodeURIComponent(target.projectId)}/accounts:lookup`;
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "x-goog-user-project": target.projectId,
    },
    body: JSON.stringify({ localId: [subject.uid] }),
    signal: AbortSignal.timeout(20_000),
  });

  if (!response.ok) {
    throw new Error(
      `Firebase account lookup failed in ${target.projectId}: HTTP ${response.status}.`
    );
  }

  const payload = await response.json().catch(() => ({}));
  const users = Array.isArray(payload.users) ? payload.users : [];
  const matched = users.find((entry) => entry && entry.localId === subject.uid);
  if (!matched) {
    throw new Error(`Firebase account lookup found no user for the resolved UID in ${target.projectId}.`);
  }

  const remoteEmail = String(matched.email || "").trim();
  if (subject.email && remoteEmail && remoteEmail.toLowerCase() !== subject.email.toLowerCase()) {
    throw new Error(
      `Refused: configured email does not match Firebase account email in ${target.projectId}.`
    );
  }

  return {
    localId: matched.localId,
    email: remoteEmail || subject.email,
    disabled: Boolean(matched.disabled),
  };
}

/**
 * Sign a 1-hour Firebase Auth custom token via IAM Credentials `signJwt`
 * using the local ADC bearer token (zero static JSON service-account keys).
 */
export async function signFirebaseCustomTokenWithAdc({
  env,
  projectId,
  signerServiceAccount,
  uid,
  claims = undefined,
  accessToken,
  nowSeconds = Math.floor(Date.now() / 1000),
  fetchImpl = fetch,
}) {
  const target = assertNonProdFirebaseTarget({ env, projectId, signerServiceAccount });
  const subject = assertValidSubject({ uid, email: "" });
  if (!accessToken) {
    throw new Error("Missing ADC access token for IAM Credentials signJwt.");
  }

  const issuedAt = Number(nowSeconds);
  if (!Number.isInteger(issuedAt) || issuedAt <= 0) {
    throw new Error("Invalid signing timestamp for Firebase custom token.");
  }

  const jwtPayload = {
    iss: target.signerServiceAccount,
    sub: target.signerServiceAccount,
    aud: IDENTITY_TOOLKIT_AUDIENCE,
    iat: issuedAt,
    exp: issuedAt + 3600,
    uid: subject.uid,
  };
  if (claims && typeof claims === "object" && Object.keys(claims).length > 0) {
    jwtPayload.claims = claims;
  }

  const url = `${IAM_CREDENTIALS_BASE}/${encodeURIComponent(target.signerServiceAccount)}:signJwt`;
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "x-goog-user-project": target.projectId,
    },
    body: JSON.stringify({ payload: JSON.stringify(jwtPayload) }),
    signal: AbortSignal.timeout(20_000),
  });

  if (!response.ok) {
    throw new Error(
      `IAM Credentials signJwt failed for ${target.projectId}: HTTP ${response.status}.`
    );
  }

  const payload = await response.json().catch(() => ({}));
  const customToken = String(payload.signedJwt || "").trim();
  if (!customToken) {
    throw new Error(`IAM Credentials signJwt returned no signedJwt for ${target.projectId}.`);
  }

  return {
    customToken,
    keyId: String(payload.keyId || "").trim(),
    expiresAt: issuedAt + 3600,
  };
}

/**
 * Exchange a Firebase custom token for a Firebase ID token in memory only.
 */
export async function exchangeFirebaseCustomToken({
  customToken,
  apiKey,
  fetchImpl = fetch,
}) {
  const token = String(customToken || "").trim();
  const key = String(apiKey || "").trim();
  if (!token) throw new Error("Missing Firebase custom token for ID token exchange.");
  if (!key) throw new Error("Missing Firebase Web API key for ID token exchange.");

  const url = `${IDENTITY_TOOLKIT_BASE}/accounts:signInWithCustomToken?key=${encodeURIComponent(key)}`;
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token, returnSecureToken: true }),
    signal: AbortSignal.timeout(20_000),
  });

  if (!response.ok) {
    throw new Error(`Firebase custom-token exchange failed: HTTP ${response.status}.`);
  }

  const payload = await response.json().catch(() => ({}));
  const idToken = String(payload.idToken || "").trim();
  if (!idToken) {
    throw new Error("Firebase custom-token exchange returned no idToken.");
  }

  return {
    idToken,
    refreshToken: String(payload.refreshToken || "").trim(),
    expiresIn: String(payload.expiresIn || "").trim(),
    localId: String(payload.localId || "").trim(),
  };
}

function resolveNonProdFirebaseApiKey({ env, projectId, apiKey = "", envFiles = [] }) {
  const explicit = sanitizeConfiguredValue(apiKey);
  if (explicit) return explicit;

  const envApiKey = sanitizeConfiguredValue(process.env.NEXT_PUBLIC_FIREBASE_API_KEY);
  const envProject = sanitizeConfiguredValue(process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID);
  if (envApiKey && (!envProject || envProject === projectId)) {
    return envApiKey;
  }

  const candidates = [
    path.join(webDir, `.env.${env}.local`),
    ...envFiles,
  ];
  for (const filePath of [...new Set(candidates)]) {
    const parsed = parseEnvFile(filePath);
    const fileProject = sanitizeConfiguredValue(parsed.NEXT_PUBLIC_FIREBASE_PROJECT_ID);
    const fileKey = sanitizeConfiguredValue(parsed.NEXT_PUBLIC_FIREBASE_API_KEY);
    if (fileKey && fileProject === projectId) {
      return fileKey;
    }
  }
  return "";
}

/**
 * Strip all bearer tokens and secrets before emitting any diagnostic or CLI JSON.
 */
export function formatSafeSummary(result) {
  return {
    ok: Boolean(result.ok),
    dryRun: Boolean(result.dryRun),
    env: result.env,
    projectId: result.projectId,
    signerServiceAccount: result.signerServiceAccount,
    subjectType: result.subjectType,
    surface: result.surface || "",
    account: result.account || "",
    uid: result.uid,
    email: result.email || "",
    verifiedAccount: Boolean(result.verifiedAccount),
    mintedCustomToken: Boolean(result.customToken),
    exchangedIdToken: Boolean(result.idToken),
    expiresIn: result.expiresIn || "",
  };
}

/**
 * Resolve a non-prod operator/reviewer subject and mint a Firebase custom token
 * (and optional ID token) purely in memory using local ADC.
 */
export async function mintOperatorFirebaseSession({
  surface = "",
  account = "",
  env = "",
  projectId = "",
  signerServiceAccount = "",
  apiKey = "",
  verifyAccount = true,
  exchangeIdToken = false,
  dryRun = false,
  envFiles = defaultReviewerIdentityEnvFiles({ repoRoot, webDir }),
  execFileSyncImpl = execFileSync,
  fetchImpl = fetch,
  nowSeconds = Math.floor(Date.now() / 1000),
} = {}) {
  const resolved = resolveBootstrapTarget({
    surface,
    account,
    env,
    projectId,
    signerServiceAccount,
    envFiles,
  });

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      ...resolved,
      verifiedAccount: false,
      customToken: "",
      idToken: "",
      refreshToken: "",
      expiresIn: "",
    };
  }

  const accessToken = readAdcAccessToken({ execFileSyncImpl });
  let verifiedEmail = resolved.email;
  let verifiedAccount = false;

  if (verifyAccount) {
    const accountInfo = await lookupFirebaseAccount({
      env: resolved.env,
      projectId: resolved.projectId,
      uid: resolved.uid,
      email: resolved.email,
      accessToken,
      fetchImpl,
    });
    if (accountInfo.disabled) {
      throw new Error(`Refused: Firebase account is disabled in ${resolved.projectId}.`);
    }
    verifiedEmail = accountInfo.email || resolved.email;
    verifiedAccount = true;
  }

  const signed = await signFirebaseCustomTokenWithAdc({
    env: resolved.env,
    projectId: resolved.projectId,
    signerServiceAccount: resolved.signerServiceAccount,
    uid: resolved.uid,
    accessToken,
    nowSeconds,
    fetchImpl,
  });

  let idToken = "";
  let refreshToken = "";
  let expiresIn = "";
  if (exchangeIdToken) {
    const resolvedApiKey = resolveNonProdFirebaseApiKey({
      env: resolved.env,
      projectId: resolved.projectId,
      apiKey,
      envFiles,
    });
    if (!resolvedApiKey) {
      throw new Error(
        `Missing NEXT_PUBLIC_FIREBASE_API_KEY matching non-prod project ${resolved.projectId} for --exchange-id-token.`
      );
    }
    const exchanged = await exchangeFirebaseCustomToken({
      customToken: signed.customToken,
      apiKey: resolvedApiKey,
      fetchImpl,
    });
    idToken = exchanged.idToken;
    refreshToken = exchanged.refreshToken;
    expiresIn = exchanged.expiresIn;
  }

  return {
    ok: true,
    dryRun: false,
    ...resolved,
    email: verifiedEmail,
    verifiedAccount,
    customToken: signed.customToken,
    idToken,
    refreshToken,
    expiresIn,
  };
}

export function parseCliArgs(argv) {
  const options = {
    surface: "",
    account: "",
    env: "",
    projectId: "",
    signerServiceAccount: "",
    verifyAccount: true,
    exchangeIdToken: false,
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const readValue = (flagName) => {
      if (arg.includes("=")) return arg.slice(arg.indexOf("=") + 1);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error(`Missing value for ${flagName}.`);
      }
      i += 1;
      return next;
    };

    if (arg === "--surface" || arg.startsWith("--surface=")) {
      options.surface = readValue("--surface");
    } else if (arg === "--account" || arg.startsWith("--account=")) {
      options.account = readValue("--account");
    } else if (arg === "--env" || arg.startsWith("--env=")) {
      options.env = readValue("--env");
    } else if (arg === "--project" || arg.startsWith("--project=")) {
      options.projectId = readValue("--project");
    } else if (arg === "--service-account" || arg.startsWith("--service-account=")) {
      options.signerServiceAccount = readValue("--service-account");
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--skip-account-lookup") {
      options.verifyAccount = false;
    } else if (arg === "--exchange-id-token") {
      options.exchangeIdToken = true;
    } else {
      throw new Error(
        `Unknown argument "${arg}". Usage: mint-operator-firebase-session.mjs (--surface <IPHONE|ANDROID|SIMULATOR|BROWSER> | --account <primary|counterpart>) --env <dev|uat> [--project <hushh-pda-dev|hushh-pda-uat>] [--service-account <sa>] [--exchange-id-token] [--skip-account-lookup] [--dry-run]`
      );
    }
  }

  return options;
}

async function main(argv) {
  const options = parseCliArgs(argv);
  const result = await mintOperatorFirebaseSession(options);
  // Emit non-secret metadata only; raw tokens never leave process memory.
  process.stdout.write(`${JSON.stringify(formatSafeSummary(result), null, 2)}\n`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
