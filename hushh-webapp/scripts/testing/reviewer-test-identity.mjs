import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CANONICAL_UID_KEY = "REVIEWER_UID";
const CANONICAL_PASSPHRASE_KEY = "REVIEWER_VAULT_PASSPHRASE";
// Second non-production fixture for two-person proofs. No deprecated aliases.
const COUNTERPART_UID_KEY = "REVIEWER_COUNTERPART_UID";
const COUNTERPART_PASSPHRASE_KEY = "REVIEWER_COUNTERPART_VAULT_PASSPHRASE";
// Optional local operator keys for two-account device/browser tests. The primary
// pair stands in for the reviewer pair only when neither half of that is set.
const OPERATOR_PRIMARY_UID_KEY = "HUSHH_OPERATOR_PRIMARY_UID";
const OPERATOR_PRIMARY_PASSPHRASE_KEY = "HUSHH_OPERATOR_PRIMARY_VAULT_PASSPHRASE";
const OPERATOR_COUNTERPART_UID_KEY = "HUSHH_OPERATOR_COUNTERPART_UID";
const OPERATOR_COUNTERPART_EMAIL_KEY = "HUSHH_OPERATOR_COUNTERPART_EMAIL";
const OPERATOR_COUNTERPART_PASSPHRASE_KEY = "HUSHH_OPERATOR_COUNTERPART_VAULT_PASSPHRASE";

const DEPRECATED_UID_KEYS = [
  "NEXT_PUBLIC_REVIEWER_UID",
  "UAT_SMOKE_USER_ID",
  "KAI_TEST_USER_ID",
  "HUSHH_SMOKE_USER_ID",
  "NEXT_PUBLIC_KAI_TEST_USER_ID",
];

const DEPRECATED_PASSPHRASE_KEYS = [
  "UAT_SMOKE_PASSPHRASE",
  "KAI_TEST_PASSPHRASE",
  "HUSHH_REVIEWER_PASSPHRASE",
  "HUSHH_KAI_TEST_PASSPHRASE",
];

export function sanitizeConfiguredValue(value) {
  const trimmed = String(value || "").trim();
  if (!trimmed) return "";
  if (/replace_with_/i.test(trimmed)) return "";
  if (/your_[a-z0-9_]+_here/i.test(trimmed)) return "";
  if (/placeholder/i.test(trimmed)) return "";
  return trimmed;
}

export function parseEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const parsed = {};
  for (const rawLine of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const separatorIndex = line.indexOf("=");
    if (separatorIndex <= 0) continue;
    const key = line.slice(0, separatorIndex).trim().replace(/^export\s+/, "");
    let value = line.slice(separatorIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    parsed[key] = value;
  }
  return parsed;
}

export function defaultOperatorTestSurfacesEnvFile({ homeDir = os.homedir() } = {}) {
  const trimmed = String(homeDir || "").trim();
  if (!trimmed) return "";
  return path.join(trimmed, ".config", "hushh", "operator-test-surfaces.env");
}

export function defaultReviewerIdentityEnvFiles({
  repoRoot,
  webDir,
  homeDir = os.homedir(),
}) {
  const candidates = [
    defaultOperatorTestSurfacesEnvFile({ homeDir }),
    path.join(repoRoot, ".env"),
    path.join(repoRoot, ".env.local"),
    path.join(repoRoot, ".env.local.local"),
    path.join(webDir, ".env.local"),
    path.join(webDir, ".env.local.local"),
    path.join(webDir, ".env.uat.local"),
    path.join(repoRoot, "consent-protocol", ".env"),
    path.join(repoRoot, "consent-protocol", ".env.local"),
  ].filter(Boolean);
  return [...new Set(candidates)];
}

function lookupValue({ sources, keys }) {
  for (const key of keys) {
    for (const source of sources) {
      const value = sanitizeConfiguredValue(source.values[key]);
      if (value) {
        return {
          key,
          source: source.label,
          value,
          deprecated: key !== keys[0],
        };
      }
    }
  }
  return null;
}

function buildSources(envFiles) {
  return [
    { label: "process.env", values: process.env },
    ...envFiles.map((filePath) => ({
      label: filePath,
      values: parseEnvFile(filePath),
    })),
  ];
}

export function resolveReviewerTestIdentity({
  envFiles = [],
  required = true,
  requireVaultPassphrase = true,
} = {}) {
  const sources = buildSources(envFiles);
  let uidMatch = lookupValue({
    sources,
    keys: [CANONICAL_UID_KEY, ...DEPRECATED_UID_KEYS],
  });
  let passphraseMatch = lookupValue({
    sources,
    keys: [CANONICAL_PASSPHRASE_KEY, ...DEPRECATED_PASSPHRASE_KEYS],
  });
  if (!uidMatch && !passphraseMatch) {
    uidMatch = lookupValue({ sources, keys: [OPERATOR_PRIMARY_UID_KEY] });
    passphraseMatch = lookupValue({ sources, keys: [OPERATOR_PRIMARY_PASSPHRASE_KEY] });
  }

  const missing = [];
  if (!uidMatch) missing.push(CANONICAL_UID_KEY);
  if (requireVaultPassphrase && !passphraseMatch) missing.push(CANONICAL_PASSPHRASE_KEY);
  if (required && missing.length > 0) {
    throw new Error(
      `missing canonical reviewer test identity value(s): ${missing.join(
        ", "
      )}. Set ${CANONICAL_UID_KEY} and ${CANONICAL_PASSPHRASE_KEY} in a maintainer-only env or secret overlay. Deprecated aliases are accepted for one release cycle, but no NEXT_PUBLIC passphrase is allowed.`
    );
  }

  return {
    reviewerUid: uidMatch?.value || "",
    reviewerVaultPassphrase: passphraseMatch?.value || "",
    uidSourceKey: uidMatch?.key || "",
    passphraseSourceKey: passphraseMatch?.key || "",
    deprecatedAliasesUsed: [uidMatch, passphraseMatch]
      .filter((match) => match?.deprecated)
      .map((match) => match.key),
  };
}

/**
 * Resolve the second reviewer identity used for two-person proofs.
 *
 * Same lookup order as the primary (process.env first, then the env files),
 * but only the canonical keys are honoured: there are no aliases. Returns
 * null when either half is absent unless `required` is set, in which case a
 * missing value throws. Values are never logged.
 */
export function resolveReviewerCounterpartIdentity({
  envFiles = [],
  required = false,
  requireVaultPassphrase = true,
} = {}) {
  const sources = buildSources(envFiles);
  const uidMatch = lookupValue({ sources, keys: [COUNTERPART_UID_KEY] });
  const passphraseMatch = lookupValue({
    sources,
    keys: [COUNTERPART_PASSPHRASE_KEY],
  });

  const missing = [];
  if (!uidMatch) missing.push(COUNTERPART_UID_KEY);
  if (requireVaultPassphrase && !passphraseMatch) missing.push(COUNTERPART_PASSPHRASE_KEY);
  if (missing.length > 0) {
    if (required) {
      throw new Error(
        `missing reviewer counterpart identity value(s): ${missing.join(
          ", "
        )}. Set ${COUNTERPART_UID_KEY} and ${COUNTERPART_PASSPHRASE_KEY} in a maintainer-only env or secret overlay.`
      );
    }
    return null;
  }

  return {
    reviewerUid: uidMatch.value,
    reviewerVaultPassphrase: passphraseMatch?.value || "",
    uidSourceKey: uidMatch.key,
    passphraseSourceKey: passphraseMatch?.key || "",
  };
}

// Test surface map: which account each test surface is signed into, so
// automation never stops to ask the developer for a user or passphrase.
// Keys: HUSHH_TEST_SURFACE_<NAME>_{UID,EMAIL,VAULT_PASSPHRASE,ENV,DEVICE,ORIGIN}.
// A surface without its own UID uses the canonical reviewer pair. Values are
// never logged; error messages name keys only.
export const TEST_SURFACES = Object.freeze(["IPHONE", "SIMULATOR", "ANDROID", "BROWSER"]);
const TEST_SURFACE_ENVIRONMENTS = Object.freeze(["dev", "uat", "prod"]);
const UID_PATTERN = /^[^\s'"`\\$]{1,128}$/;
const EMAIL_PATTERN = /^[^\s'"`\\$@]{1,64}@[^\s'"`\\$@]{1,189}\.[^\s'"`\\$@]{2,63}$/;
const DEVICE_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

function validateEmail(key, value) {
  if (value.length > 254 || !EMAIL_PATTERN.test(value)) {
    throw new Error(`${key} must be a valid email address without spaces or quotes.`);
  }
  return value;
}

/**
 * Resolve the optional local operator counterpart identity used for two-account
 * device or browser proofs, falling back to resolveReviewerCounterpartIdentity.
 *
 * Reads HUSHH_OPERATOR_COUNTERPART_{UID,EMAIL,VAULT_PASSPHRASE} from process.env
 * first, then envFiles. Never mixes an operator UID with a reviewer passphrase
 * or vice versa, and never echoes values in errors.
 */
export function resolveOperatorCounterpartIdentity({
  envFiles = [],
  required = false,
  requireVaultPassphrase = true,
} = {}) {
  const sources = buildSources(envFiles);
  const uidMatch = lookupValue({ sources, keys: [OPERATOR_COUNTERPART_UID_KEY] });
  const emailMatch = lookupValue({ sources, keys: [OPERATOR_COUNTERPART_EMAIL_KEY] });
  const passphraseMatch = lookupValue({
    sources,
    keys: [OPERATOR_COUNTERPART_PASSPHRASE_KEY],
  });

  const email = emailMatch ? validateEmail(OPERATOR_COUNTERPART_EMAIL_KEY, emailMatch.value) : "";

  if (!uidMatch) {
    if (passphraseMatch) {
      throw new Error(
        `${OPERATOR_COUNTERPART_PASSPHRASE_KEY} is set without ${OPERATOR_COUNTERPART_UID_KEY}; an operator counterpart passphrase is never paired with another account.`
      );
    }
    const reviewerCounterpart = resolveReviewerCounterpartIdentity({
      envFiles,
      required,
      requireVaultPassphrase,
    });
    if (!reviewerCounterpart) return null;
    return {
      ...reviewerCounterpart,
      email,
      emailSourceKey: emailMatch?.key || "",
      fallbackToReviewerCounterpart: true,
    };
  }

  if (!UID_PATTERN.test(uidMatch.value)) {
    throw new Error(
      `${OPERATOR_COUNTERPART_UID_KEY} must be a single account id without spaces or quotes.`
    );
  }
  if (requireVaultPassphrase && !passphraseMatch) {
    throw new Error(
      `${OPERATOR_COUNTERPART_UID_KEY} is set without ${OPERATOR_COUNTERPART_PASSPHRASE_KEY}; set both or neither.`
    );
  }

  return {
    reviewerUid: uidMatch.value,
    reviewerVaultPassphrase: passphraseMatch?.value || "",
    email,
    uidSourceKey: uidMatch.key,
    passphraseSourceKey: passphraseMatch?.key || "",
    emailSourceKey: emailMatch?.key || "",
    fallbackToReviewerCounterpart: false,
  };
}

export function testSurfaceKey(surface, field) {
  return `HUSHH_TEST_SURFACE_${surface}_${field}`;
}

export function normalizeTestSurfaceName(surface) {
  const name = String(surface || "").trim().toUpperCase();
  if (!TEST_SURFACES.includes(name)) {
    throw new Error(
      `unknown test surface "${String(surface || "")}"; expected one of ${TEST_SURFACES.join(", ")}.`
    );
  }
  return name;
}

function validateOrigin(key, value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${key} must be an exact http(s) origin such as http://localhost:3000.`);
  }
  if (!/^https?:$/.test(parsed.protocol) || parsed.origin !== value) {
    throw new Error(`${key} must be an exact http(s) origin such as http://localhost:3000.`);
  }
  return value;
}

/**
 * Resolve the account a test surface is signed into.
 *
 * Order: the surface's own HUSHH_TEST_SURFACE_<NAME>_UID and
 * _VAULT_PASSPHRASE (process.env, then envFiles); when the surface has no UID,
 * the canonical reviewer pair via resolveReviewerTestIdentity. A surface pair
 * is never mixed with the reviewer pair: a surface passphrase without its UID,
 * or a surface UID without its passphrase (when required), is rejected.
 * Optional _ENV (dev|uat|prod), _DEVICE (UDID or adb serial) and _ORIGIN
 * (exact http(s) origin) apply in both cases.
 */
export function resolveTestSurfaceIdentity({
  surface,
  envFiles = [],
  requireVaultPassphrase = true,
} = {}) {
  const name = normalizeTestSurfaceName(surface);
  const sources = buildSources(envFiles);
  const read = (field) => lookupValue({ sources, keys: [testSurfaceKey(name, field)] });

  const uidMatch = read("UID");
  const emailMatch = read("EMAIL");
  const passphraseMatch = read("VAULT_PASSPHRASE");
  const email = emailMatch?.value || "";
  const environment = read("ENV")?.value || "";
  const device = read("DEVICE")?.value || "";
  const origin = read("ORIGIN")?.value || "";

  if (email) validateEmail(testSurfaceKey(name, "EMAIL"), email);
  if (environment && !TEST_SURFACE_ENVIRONMENTS.includes(environment)) {
    throw new Error(
      `${testSurfaceKey(name, "ENV")} must be one of ${TEST_SURFACE_ENVIRONMENTS.join(", ")}.`
    );
  }
  if (device && !DEVICE_PATTERN.test(device)) {
    throw new Error(`${testSurfaceKey(name, "DEVICE")} must be a device UDID or adb serial.`);
  }
  if (origin) validateOrigin(testSurfaceKey(name, "ORIGIN"), origin);

  const placement = { surface: name, email, environment, device, origin };

  if (!uidMatch) {
    if (passphraseMatch) {
      throw new Error(
        `${testSurfaceKey(name, "VAULT_PASSPHRASE")} is set without ${testSurfaceKey(
          name,
          "UID"
        )}; a surface passphrase is never paired with another account.`
      );
    }
    const reviewer = resolveReviewerTestIdentity({ envFiles, requireVaultPassphrase });
    return { ...placement, ...reviewer, fallbackToReviewer: true };
  }

  if (!UID_PATTERN.test(uidMatch.value)) {
    throw new Error(`${testSurfaceKey(name, "UID")} must be a single account id without spaces or quotes.`);
  }
  if (requireVaultPassphrase && !passphraseMatch) {
    throw new Error(
      `${testSurfaceKey(name, "UID")} is set without ${testSurfaceKey(
        name,
        "VAULT_PASSPHRASE"
      )}; set both or neither.`
    );
  }

  return {
    ...placement,
    reviewerUid: uidMatch.value,
    reviewerVaultPassphrase: passphraseMatch?.value || "",
    uidSourceKey: uidMatch.key,
    passphraseSourceKey: passphraseMatch?.key || "",
    deprecatedAliasesUsed: [],
    fallbackToReviewer: false,
  };
}
