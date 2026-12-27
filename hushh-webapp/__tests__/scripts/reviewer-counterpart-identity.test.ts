import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  defaultOperatorTestSurfacesEnvFile,
  defaultReviewerIdentityEnvFiles,
  resolveOperatorCounterpartIdentity,
  resolveReviewerCounterpartIdentity,
  resolveReviewerTestIdentity,
  resolveTestSurfaceIdentity,
} from "../../scripts/testing/reviewer-test-identity.mjs";

const COUNTERPART_KEYS = [
  "REVIEWER_COUNTERPART_UID",
  "REVIEWER_COUNTERPART_VAULT_PASSPHRASE",
] as const;

describe("reviewer counterpart identity resolver", () => {
  let fixtureRoot = "";
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    fixtureRoot = mkdtempSync(path.join(tmpdir(), "hushh-reviewer-counterpart-"));
    for (const key of COUNTERPART_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    rmSync(fixtureRoot, { recursive: true, force: true });
    for (const key of COUNTERPART_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  it("resolves the counterpart pair from an env file", () => {
    const envFile = path.join(fixtureRoot, ".env.local");
    writeFileSync(
      envFile,
      [
        "REVIEWER_UID=primary_uid_123",
        "REVIEWER_VAULT_PASSPHRASE=primary-passphrase",
        'REVIEWER_COUNTERPART_UID="counterpart_uid_456"',
        "REVIEWER_COUNTERPART_VAULT_PASSPHRASE='counterpart-passphrase'",
        "",
      ].join("\n"),
    );

    const identity = resolveReviewerCounterpartIdentity({ envFiles: [envFile] });

    expect(identity).toEqual({
      reviewerUid: "counterpart_uid_456",
      reviewerVaultPassphrase: "counterpart-passphrase",
      uidSourceKey: "REVIEWER_COUNTERPART_UID",
      passphraseSourceKey: "REVIEWER_COUNTERPART_VAULT_PASSPHRASE",
    });

    const primary = resolveReviewerTestIdentity({ envFiles: [envFile] });
    expect(primary.reviewerUid).toBe("primary_uid_123");
    expect(primary.reviewerUid).not.toBe(identity?.reviewerUid);
  });

  it("returns null when the counterpart pair is absent", () => {
    const envFile = path.join(fixtureRoot, ".env.local");
    writeFileSync(
      envFile,
      ["REVIEWER_UID=primary_uid_123", "REVIEWER_VAULT_PASSPHRASE=primary-passphrase", ""].join(
        "\n",
      ),
    );

    expect(resolveReviewerCounterpartIdentity({ envFiles: [envFile] })).toBeNull();
    expect(
      resolveReviewerCounterpartIdentity({
        envFiles: [path.join(fixtureRoot, "missing.env")],
      }),
    ).toBeNull();
  });

  it("returns null when only one half is configured and ignores placeholders", () => {
    const envFile = path.join(fixtureRoot, ".env.local");
    writeFileSync(
      envFile,
      [
        "REVIEWER_COUNTERPART_UID=counterpart_uid_456",
        "REVIEWER_COUNTERPART_VAULT_PASSPHRASE=replace_with_counterpart_passphrase",
        "",
      ].join("\n"),
    );

    expect(resolveReviewerCounterpartIdentity({ envFiles: [envFile] })).toBeNull();
  });

  it("does not honour the primary aliases for the counterpart", () => {
    const envFile = path.join(fixtureRoot, ".env.local");
    writeFileSync(
      envFile,
      ["UAT_SMOKE_USER_ID=legacy_uid", "UAT_SMOKE_PASSPHRASE=legacy-passphrase", ""].join("\n"),
    );

    expect(resolveReviewerCounterpartIdentity({ envFiles: [envFile] })).toBeNull();
  });

  it("throws only when required is set", () => {
    expect(() =>
      resolveReviewerCounterpartIdentity({ envFiles: [], required: true }),
    ).toThrow(/REVIEWER_COUNTERPART_UID/);
  });

  it("prefers process.env over the env file, like the primary resolver", () => {
    const envFile = path.join(fixtureRoot, ".env.local");
    writeFileSync(
      envFile,
      [
        "REVIEWER_COUNTERPART_UID=file_uid",
        "REVIEWER_COUNTERPART_VAULT_PASSPHRASE=file-passphrase",
        "",
      ].join("\n"),
    );
    process.env.REVIEWER_COUNTERPART_UID = "env_uid";
    process.env.REVIEWER_COUNTERPART_VAULT_PASSPHRASE = "env-passphrase";

    const identity = resolveReviewerCounterpartIdentity({ envFiles: [envFile] });
    expect(identity?.reviewerUid).toBe("env_uid");
    expect(identity?.reviewerVaultPassphrase).toBe("env-passphrase");
  });
  it("permits an explicit UID-only human counterpart while legacy mode still requires a pair", () => {
    process.env.REVIEWER_COUNTERPART_UID = "human_counterpart";
    expect(resolveReviewerCounterpartIdentity({ requireVaultPassphrase: false })).toMatchObject({
      reviewerUid: "human_counterpart", reviewerVaultPassphrase: "",
    });
    expect(resolveReviewerCounterpartIdentity()).toBeNull();
    delete process.env.REVIEWER_COUNTERPART_UID;
    expect(() => resolveReviewerCounterpartIdentity({ required: true, requireVaultPassphrase: false })).toThrow(/REVIEWER_COUNTERPART_UID/);
  });

});

describe("test surface identity resolver", () => {
  const SURFACE_KEYS = [
    "REVIEWER_UID",
    "REVIEWER_VAULT_PASSPHRASE",
    "HUSHH_UI_TEST_REVIEWER_EMAIL",
    ...["UID", "EMAIL", "VAULT_PASSPHRASE", "ENV", "DEVICE", "ORIGIN"].map(
      (field) => `HUSHH_TEST_SURFACE_IPHONE_${field}`,
    ),
  ];
  let fixtureRoot = "";
  let envFile = "";
  const savedEnv: Record<string, string | undefined> = {};

  const writeEnv = (lines: string[]) => writeFileSync(envFile, [...lines, ""].join("\n"));

  beforeEach(() => {
    fixtureRoot = mkdtempSync(path.join(tmpdir(), "hushh-test-surface-"));
    envFile = path.join(fixtureRoot, ".env.local");
    for (const key of SURFACE_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    rmSync(fixtureRoot, { recursive: true, force: true });
    for (const key of SURFACE_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  it("resolves a surface's own account and placement, with process.env first", () => {
      writeEnv([
      "REVIEWER_UID=reviewer_uid",
      "REVIEWER_VAULT_PASSPHRASE=reviewer-passphrase",
      "HUSHH_TEST_SURFACE_IPHONE_UID=file_phone_uid",
      "HUSHH_TEST_SURFACE_IPHONE_EMAIL=operator@example.com",
      "HUSHH_TEST_SURFACE_IPHONE_VAULT_PASSPHRASE=phone-passphrase",
      "HUSHH_TEST_SURFACE_IPHONE_ENV=uat",
      "HUSHH_TEST_SURFACE_IPHONE_DEVICE=00008140-000A1B2C3D4E5F6A",
    ]);
    process.env.HUSHH_TEST_SURFACE_IPHONE_UID = "env_phone_uid";

    expect(resolveTestSurfaceIdentity({ surface: "iphone", envFiles: [envFile] })).toMatchObject({
      surface: "IPHONE",
      reviewerUid: "env_phone_uid",
      email: "operator@example.com",
      reviewerVaultPassphrase: "phone-passphrase",
      environment: "uat",
      device: "00008140-000A1B2C3D4E5F6A",
      fallbackToReviewer: false,
    });
  });

  it("falls back to the reviewer pair when the surface has no account of its own", () => {
    writeEnv([
      "REVIEWER_UID=reviewer_uid",
      "REVIEWER_VAULT_PASSPHRASE=reviewer-passphrase",
      "HUSHH_TEST_SURFACE_IPHONE_DEVICE=00008140-000A1B2C3D4E5F6A",
      "HUSHH_TEST_SURFACE_IPHONE_UID=replace_with_phone_uid",
    ]);

    expect(resolveTestSurfaceIdentity({ surface: "IPHONE", envFiles: [envFile] })).toMatchObject({
      reviewerUid: "reviewer_uid",
      reviewerVaultPassphrase: "reviewer-passphrase",
      device: "00008140-000A1B2C3D4E5F6A",
      fallbackToReviewer: true,
    });
  });

  it("rejects malformed or half-configured surfaces without echoing values", () => {
    const secret = "phone-secret-passphrase";
    const cases: Array<[string[], RegExp]> = [
      [[`HUSHH_TEST_SURFACE_IPHONE_VAULT_PASSPHRASE=${secret}`], /set without HUSHH_TEST_SURFACE_IPHONE_UID/],
      [["HUSHH_TEST_SURFACE_IPHONE_UID=phone_uid"], /set both or neither/],
      [["HUSHH_TEST_SURFACE_IPHONE_UID=two words", `HUSHH_TEST_SURFACE_IPHONE_VAULT_PASSPHRASE=${secret}`], /_UID must be/],
      [["HUSHH_TEST_SURFACE_IPHONE_UID=phone_uid", "HUSHH_TEST_SURFACE_IPHONE_EMAIL=not-an-email", `HUSHH_TEST_SURFACE_IPHONE_VAULT_PASSPHRASE=${secret}`], /_EMAIL must be a valid email/],
      [["HUSHH_TEST_SURFACE_IPHONE_UID=phone_uid", "HUSHH_TEST_SURFACE_IPHONE_EMAIL=bad email@example.com", `HUSHH_TEST_SURFACE_IPHONE_VAULT_PASSPHRASE=${secret}`], /_EMAIL must be a valid email/],
      [["HUSHH_TEST_SURFACE_IPHONE_ENV=staging"], /_ENV must be one of dev, uat, prod/],
      [["HUSHH_TEST_SURFACE_IPHONE_DEVICE=bad device!"], /_DEVICE must be/],
      [["HUSHH_TEST_SURFACE_IPHONE_ORIGIN=http://localhost:3000/one"], /_ORIGIN must be an exact/],
    ];
    for (const [lines, message] of cases) {
      writeEnv(["REVIEWER_UID=reviewer_uid", "REVIEWER_VAULT_PASSPHRASE=reviewer-passphrase", ...lines]);
      let error: unknown;
      try {
        resolveTestSurfaceIdentity({ surface: "IPHONE", envFiles: [envFile] });
      } catch (caught) {
        error = caught;
      }
      expect(String(error)).toMatch(message);
      expect(String(error)).not.toContain(secret);
    }
    expect(() => resolveTestSurfaceIdentity({ surface: "watch", envFiles: [] })).toThrow(
      /unknown test surface/,
    );
  });

  it("exports the surface pair under the names the UI tests already read", () => {
    const output = execFileSync(
      process.execPath,
      [path.resolve(__dirname, "../../scripts/testing/export-reviewer-test-env.mjs"), "--surface", "iphone"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: fixtureRoot,
          HUSHH_TEST_SURFACE_IPHONE_UID: "phone_uid",
          HUSHH_TEST_SURFACE_IPHONE_EMAIL: "operator@example.com",
          HUSHH_TEST_SURFACE_IPHONE_VAULT_PASSPHRASE: "phone-passphrase",
          HUSHH_TEST_SURFACE_IPHONE_ORIGIN: "http://localhost:3000",
        },
      },
    );
    expect(output).toContain("export HUSHH_UI_TEST_REVIEWER_UID='phone_uid'\n");
    expect(output).toContain("export HUSHH_UI_TEST_REVIEWER_EMAIL='operator@example.com'\n");
    expect(output).toContain("export HUSHH_UI_TEST_REVIEWER_VAULT_PASSPHRASE='phone-passphrase'\n");
    expect(output).toContain("export HUSHH_UI_TEST_SURFACE='IPHONE'\n");
    expect(output).toContain("export HUSHH_UI_TEST_SURFACE_ORIGIN='http://localhost:3000'\n");
  });

  it("includes ~/.config/hushh/operator-test-surfaces.env in default env files with process.env still highest precedence", () => {
    const fakeHome = path.join(fixtureRoot, "home");
    const overlayFile = defaultOperatorTestSurfacesEnvFile({ homeDir: fakeHome });
    mkdirSync(path.dirname(overlayFile), { recursive: true });
    writeFileSync(
      overlayFile,
      [
        "HUSHH_TEST_SURFACE_IPHONE_UID=overlay_phone_uid",
        "HUSHH_TEST_SURFACE_IPHONE_EMAIL=overlay@example.com",
        "HUSHH_TEST_SURFACE_IPHONE_VAULT_PASSPHRASE=overlay-passphrase",
        "HUSHH_TEST_SURFACE_IPHONE_ENV=uat",
        "",
      ].join("\n"),
    );

    const files = defaultReviewerIdentityEnvFiles({
      repoRoot: path.join(fixtureRoot, "repo"),
      webDir: path.join(fixtureRoot, "repo", "hushh-webapp"),
      homeDir: fakeHome,
    });
    expect(files[0]).toBe(overlayFile);

    expect(resolveTestSurfaceIdentity({ surface: "IPHONE", envFiles: files })).toMatchObject({
      reviewerUid: "overlay_phone_uid",
      email: "overlay@example.com",
      reviewerVaultPassphrase: "overlay-passphrase",
      environment: "uat",
      fallbackToReviewer: false,
    });

    process.env.HUSHH_TEST_SURFACE_IPHONE_UID = "process_env_uid";
    expect(resolveTestSurfaceIdentity({ surface: "IPHONE", envFiles: files })).toMatchObject({
      reviewerUid: "process_env_uid",
      email: "overlay@example.com",
      reviewerVaultPassphrase: "overlay-passphrase",
    });
  });

  it("wires PERF_SURFACE, reviewer email forwarding, dual passphrase guards, and iOS post-unlock prompt handling", () => {
    const webDir = path.resolve(__dirname, "../..");
    const iosCard = readFileSync(path.join(webDir, "scripts/perf/ios-perf-card.sh"), "utf8");
    const androidCard = readFileSync(path.join(webDir, "scripts/perf/android-perf-card.sh"), "utf8");
    const uiTests = readFileSync(path.join(webDir, "ios/App/AppUITests/AppUITests.swift"), "utf8");

    expect(iosCard).toContain('export-reviewer-test-env.mjs --surface "$PERF_SURFACE"');
    expect(iosCard).toContain('TEST_RUNNER_HUSHH_UI_TEST_REVIEWER_EMAIL="${HUSHH_UI_TEST_REVIEWER_EMAIL:-}"');
    expect(iosCard).toContain('for secret in "${REVIEWER_VAULT_PASSPHRASE:-}" "${HUSHH_UI_TEST_REVIEWER_VAULT_PASSPHRASE:-}"');

    expect(androidCard).toContain('export-reviewer-test-env.mjs --surface "$PERF_SURFACE"');
    expect(androidCard).toContain('for secret in "${REVIEWER_VAULT_PASSPHRASE:-}" "${HUSHH_UI_TEST_REVIEWER_VAULT_PASSPHRASE:-}"');

    const unlockStart = uiTests.indexOf("private func perfUnlockVault(");
    const unlockEnd = uiTests.indexOf("private func perfLabelExists(", unlockStart);
    expect(unlockStart).toBeGreaterThan(-1);
    expect(unlockEnd).toBeGreaterThan(unlockStart);
    const unlockBody = uiTests.slice(unlockStart, unlockEnd);
    expect(unlockBody).toContain('host.buttons["Not now, continue with password"].firstMatch');
    expect(unlockBody).toContain('PERF_UNLOCK dismissed=quicker-unlock-prompt');
    expect(unlockBody).toContain('host.staticTexts["Allow notifications?"].firstMatch');
    expect(unlockBody).toContain('PERF_UNLOCK dismissed=notifications-prompt');
    expect(unlockBody).toContain('springboard.alerts.matching(NSPredicate(format: "label CONTAINS[c] %@", "Low Battery"))');
    expect(unlockBody).toContain('["Close", "Dismiss", "OK"]');
    expect(unlockBody).toContain('PERF_UNLOCK dismissed=low-battery-alert');
    expect(unlockBody).not.toContain('"Low Power Mode"');
  });
});

describe("operator counterpart identity resolver", () => {
  const OPERATOR_COUNTERPART_KEYS = [
    "HUSHH_OPERATOR_COUNTERPART_UID",
    "HUSHH_OPERATOR_COUNTERPART_EMAIL",
    "HUSHH_OPERATOR_COUNTERPART_VAULT_PASSPHRASE",
    "REVIEWER_COUNTERPART_UID",
    "REVIEWER_COUNTERPART_VAULT_PASSPHRASE",
  ] as const;

  let fixtureRoot = "";
  let envFile = "";
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    fixtureRoot = mkdtempSync(path.join(tmpdir(), "hushh-operator-counterpart-"));
    envFile = path.join(fixtureRoot, ".env.local");
    for (const key of OPERATOR_COUNTERPART_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    rmSync(fixtureRoot, { recursive: true, force: true });
    for (const key of OPERATOR_COUNTERPART_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  it("resolves HUSHH_OPERATOR_COUNTERPART_{UID,EMAIL,VAULT_PASSPHRASE} with process.env precedence", () => {
    writeFileSync(
      envFile,
      [
        "HUSHH_OPERATOR_COUNTERPART_UID=op_counterpart_file_uid",
        "HUSHH_OPERATOR_COUNTERPART_EMAIL=counterpart@example.com",
        "HUSHH_OPERATOR_COUNTERPART_VAULT_PASSPHRASE=op-counterpart-pass",
        "REVIEWER_COUNTERPART_UID=reviewer_counterpart_uid",
        "REVIEWER_COUNTERPART_VAULT_PASSPHRASE=reviewer-counterpart-pass",
        "",
      ].join("\n"),
    );
    process.env.HUSHH_OPERATOR_COUNTERPART_UID = "op_counterpart_env_uid";

    expect(resolveOperatorCounterpartIdentity({ envFiles: [envFile] })).toEqual({
      reviewerUid: "op_counterpart_env_uid",
      reviewerVaultPassphrase: "op-counterpart-pass",
      email: "counterpart@example.com",
      uidSourceKey: "HUSHH_OPERATOR_COUNTERPART_UID",
      passphraseSourceKey: "HUSHH_OPERATOR_COUNTERPART_VAULT_PASSPHRASE",
      emailSourceKey: "HUSHH_OPERATOR_COUNTERPART_EMAIL",
      fallbackToReviewerCounterpart: false,
    });
  });

  it("falls back to resolveReviewerCounterpartIdentity when operator counterpart UID is absent", () => {
    writeFileSync(
      envFile,
      [
        "REVIEWER_COUNTERPART_UID=reviewer_counterpart_uid",
        "REVIEWER_COUNTERPART_VAULT_PASSPHRASE=reviewer-counterpart-pass",
        "",
      ].join("\n"),
    );

    expect(resolveOperatorCounterpartIdentity({ envFiles: [envFile] })).toMatchObject({
      reviewerUid: "reviewer_counterpart_uid",
      reviewerVaultPassphrase: "reviewer-counterpart-pass",
      email: "",
      fallbackToReviewerCounterpart: true,
    });
  });

  it("rejects half-configured or malformed operator counterpart credentials without echoing secrets", () => {
    const secret = "op-counterpart-secret";
    writeFileSync(envFile, `HUSHH_OPERATOR_COUNTERPART_VAULT_PASSPHRASE=${secret}\n`);
    expect(() => resolveOperatorCounterpartIdentity({ envFiles: [envFile] })).toThrow(
      /HUSHH_OPERATOR_COUNTERPART_VAULT_PASSPHRASE is set without HUSHH_OPERATOR_COUNTERPART_UID/,
    );

    writeFileSync(envFile, "HUSHH_OPERATOR_COUNTERPART_UID=op_uid\n");
    expect(() => resolveOperatorCounterpartIdentity({ envFiles: [envFile] })).toThrow(
      /HUSHH_OPERATOR_COUNTERPART_UID is set without HUSHH_OPERATOR_COUNTERPART_VAULT_PASSPHRASE/,
    );

    writeFileSync(
      envFile,
      [
        "HUSHH_OPERATOR_COUNTERPART_UID=op_uid",
        "HUSHH_OPERATOR_COUNTERPART_EMAIL=bad-email",
        `HUSHH_OPERATOR_COUNTERPART_VAULT_PASSPHRASE=${secret}`,
        "",
      ].join("\n"),
    );
    let caught: unknown;
    try {
      resolveOperatorCounterpartIdentity({ envFiles: [envFile] });
    } catch (error) {
      caught = error;
    }
    expect(String(caught)).toMatch(/HUSHH_OPERATOR_COUNTERPART_EMAIL must be a valid email/);
    expect(String(caught)).not.toContain(secret);
  });
});
