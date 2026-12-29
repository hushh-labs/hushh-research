import { statSync } from "node:fs";
import {
  defaultOperatorTestSurfacesEnvFile,
  parseEnvFile,
  resolveOperatorCounterpartIdentity,
  resolveReviewerTestIdentity,
  resolveTestSurfaceIdentity,
  sanitizeConfiguredValue,
  TEST_SURFACES,
  testSurfaceKey,
} from "./reviewer-test-identity.mjs";

const mode = process.argv[2];
if (!["local", "dev", "uat", "prod"].includes(mode)) process.exit(1);

function accounts() {
  const file = defaultOperatorTestSurfacesEnvFile();
  const stat = statSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error();
  const envFiles = [file];
  const values = parseEnvFile(file);
  const read = (key) => sanitizeConfiguredValue(process.env[key]) || sanitizeConfiguredValue(values[key]);

  function missingKeys(prefix, identity) {
    const missing = [];
    if (!identity?.reviewerUid && !read(prefix + "_UID")) missing.push(prefix + "_UID");
    if (!identity?.reviewerVaultPassphrase && !read(prefix + "_VAULT_PASSPHRASE")) {
      missing.push(prefix + "_VAULT_PASSPHRASE");
    }
    return missing;
  }

  function pair(identity, prefix) {
    const missing = missingKeys(prefix, identity);
    const status = missing.length === 2 ? "missing" : missing.length ? "incomplete" : "set";
    return { status, environment: mode, missing };
  }

  const options = { envFiles, required: false, requireVaultPassphrase: false };
  const primary = resolveReviewerTestIdentity(options);
  const primaryKey = primary.uidSourceKey || primary.passphraseSourceKey;
  const first = pair(primary, primaryKey.startsWith("HUSHH_OPERATOR_PRIMARY_")
    ? "HUSHH_OPERATOR_PRIMARY" : "REVIEWER");
  let counterpart;
  let second;
  try {
    counterpart = resolveOperatorCounterpartIdentity(options);
    second = pair(counterpart, counterpart && !counterpart.fallbackToReviewerCounterpart
      ? "HUSHH_OPERATOR_COUNTERPART" : "REVIEWER_COUNTERPART");
  } catch {
    second = { status: "incomplete", environment: mode, missing: missingKeys("HUSHH_OPERATOR_COUNTERPART") };
  }

  const surfaces = {};
  for (const surface of TEST_SURFACES) {
    const name = surface.toLowerCase();
    try {
      const identity = resolveTestSurfaceIdentity({ surface, envFiles });
      surfaces[name] = { status: "set", environment: identity.environment || mode };
    } catch {
      const environment = read(testSurfaceKey(surface, "ENV"));
      const override = read(testSurfaceKey(surface, "UID")) || read(testSurfaceKey(surface, "VAULT_PASSPHRASE"));
      const configured = override || environment || ["EMAIL", "DEVICE", "ORIGIN"]
        .some((field) => read(testSurfaceKey(surface, field)));
      surfaces[name] = {
        status: configured ? "incomplete" : first.status,
        environment: !environment ? mode : ["dev", "uat", "prod"].includes(environment) ? environment : "invalid",
        missing: override ? missingKeys("HUSHH_TEST_SURFACE_" + surface) : first.missing,
      };
    }
  }

  return {
    first, second, surfaces,
    different_people: primary.reviewerUid && counterpart?.reviewerUid
      ? primary.reviewerUid !== counterpart.reviewerUid : null,
    readable_by_others: Boolean(stat && (stat.mode & 0o044)),
  };
}

let report;
try {
  report = accounts();
} catch {
  report = { warning: "Cannot read the private test account file." };
}
if (process.argv.includes("--json")) {
  console.log(JSON.stringify(report));
} else {
  console.log("Test accounts");
  if (report.warning) {
    console.log("  WARN " + report.warning);
  } else {
    const { first, second, surfaces, different_people: distinct } = report;
    for (const [name, entry] of Object.entries({ first, second, ...surfaces })) {
      const missing = entry.missing?.length ? "  Missing " + entry.missing.join(", ") : "";
      console.log(`  ${name.padEnd(12)} ${entry.status.padEnd(12)} ${entry.environment}${missing}`);
    }
    console.log("  Different people  " + (distinct === null ? "unknown" : distinct ? "yes" : "no"));
    if (report.readable_by_others) console.log("  WARN Test account file is readable by others.");
  }
}
