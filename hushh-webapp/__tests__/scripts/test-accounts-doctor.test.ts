// @vitest-environment node
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("reports optional test account readiness without exposing identities or passphrases", () => {
  const home = mkdtempSync(join(tmpdir(), "doctor-accounts-"));
  const dir = join(home, ".config", "hushh");
  const file = join(dir, "operator-test-surfaces.env");
  const script = join(__dirname, "../../scripts/testing/test-accounts-doctor.mjs");
  function run(...flags: string[]) {
    const { status, stdout, stderr } = spawnSync(process.execPath, [script, "local", ...flags], {
      cwd: home, env: { HOME: home }, encoding: "utf8",
    });
    expect(status).toBe(0);
    expect(/canary/i.test(stdout + stderr)).toBe(false);
    return stdout;
  }
  const report = () => JSON.parse(run("--json"));
  try {
    expect(report()).toMatchObject({
      first: { status: "missing" }, second: { status: "missing" }, different_people: null,
    });
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, "REVIEWER_UID=canary-a\nREVIEWER_COUNTERPART_VAULT_PASSPHRASE=canary-b\n", {
      mode: 0o600,
    });
    expect(report()).toMatchObject({
      first: { status: "incomplete", missing: ["REVIEWER_VAULT_PASSPHRASE"] },
      second: { status: "incomplete", missing: ["REVIEWER_COUNTERPART_UID"] },
      readable_by_others: false,
    });
    // The operator names stand in for account A as a pair, never half of one.
    writeFileSync(file, "HUSHH_OPERATOR_PRIMARY_UID=canary-p\nHUSHH_OPERATOR_PRIMARY_VAULT_PASSPHRASE=canary-key-p\n");
    expect(report()).toMatchObject({ first: { status: "set" }, second: { status: "missing" } });
    writeFileSync(file, "REVIEWER_UID=canary-a\nHUSHH_OPERATOR_PRIMARY_VAULT_PASSPHRASE=canary-key-p\n");
    expect(report()).toMatchObject({ first: { status: "incomplete", missing: ["REVIEWER_VAULT_PASSPHRASE"] } });
    const pair = [
      "REVIEWER_UID=canary-a", "REVIEWER_VAULT_PASSPHRASE=canary-key-a",
      "REVIEWER_COUNTERPART_UID=canary-a", "REVIEWER_COUNTERPART_VAULT_PASSPHRASE=canary-key-b",
    ].join("\n");
    writeFileSync(file, pair + "\nHUSHH_TEST_SURFACE_BROWSER_UID=canary-browser");
    expect(report()).toMatchObject({
      different_people: false,
      surfaces: { browser: { status: "incomplete", missing: ["HUSHH_TEST_SURFACE_BROWSER_VAULT_PASSPHRASE"] } },
    });
    writeFileSync(file, [
      pair,
      "HUSHH_OPERATOR_COUNTERPART_UID=canary-b", "HUSHH_OPERATOR_COUNTERPART_VAULT_PASSPHRASE=canary-other",
      "HUSHH_OPERATOR_COUNTERPART_EMAIL=canary@example.invalid", "HUSHH_TEST_SURFACE_IPHONE_ENV=dev",
      "HUSHH_TEST_SURFACE_IPHONE_DEVICE=canary-device", "HUSHH_TEST_SURFACE_BROWSER_ORIGIN=https://canary.invalid",
    ].join("\n"));
    chmodSync(file, 0o644);
    expect(report()).toMatchObject({
      first: { status: "set" }, second: { status: "set" }, different_people: true, readable_by_others: true,
      surfaces: {
        iphone: { status: "set", environment: "dev" }, android: { status: "set" },
        simulator: { status: "set" }, browser: { status: "set" },
      },
    });
    expect(run().includes("Test accounts")).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
