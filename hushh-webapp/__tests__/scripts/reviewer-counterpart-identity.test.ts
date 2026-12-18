import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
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
    ...["UID", "VAULT_PASSPHRASE", "ENV", "DEVICE", "ORIGIN"].map(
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
      "HUSHH_TEST_SURFACE_IPHONE_VAULT_PASSPHRASE=phone-passphrase",
      "HUSHH_TEST_SURFACE_IPHONE_ENV=uat",
      "HUSHH_TEST_SURFACE_IPHONE_DEVICE=00008140-000A1B2C3D4E5F6A",
    ]);
    process.env.HUSHH_TEST_SURFACE_IPHONE_UID = "env_phone_uid";

    expect(resolveTestSurfaceIdentity({ surface: "iphone", envFiles: [envFile] })).toMatchObject({
      surface: "IPHONE",
      reviewerUid: "env_phone_uid",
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
          HUSHH_TEST_SURFACE_IPHONE_UID: "phone_uid",
          HUSHH_TEST_SURFACE_IPHONE_VAULT_PASSPHRASE: "phone-passphrase",
          HUSHH_TEST_SURFACE_IPHONE_ORIGIN: "http://localhost:3000",
        },
      },
    );
    expect(output).toContain("export HUSHH_UI_TEST_REVIEWER_UID='phone_uid'\n");
    expect(output).toContain("export HUSHH_UI_TEST_REVIEWER_VAULT_PASSPHRASE='phone-passphrase'\n");
    expect(output).toContain("export HUSHH_UI_TEST_SURFACE='IPHONE'\n");
    expect(output).toContain("export HUSHH_UI_TEST_SURFACE_ORIGIN='http://localhost:3000'\n");
  });
});
