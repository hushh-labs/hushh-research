// @vitest-environment node
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  assertNonProdFirebaseTarget,
  formatSafeSummary,
  mintOperatorFirebaseSession,
  resolveBootstrapTarget,
} from "../../scripts/testing/mint-operator-firebase-session.mjs";

const CLI_PATH = path.resolve(
  __dirname,
  "../../scripts/testing/mint-operator-firebase-session.mjs",
);

const CLEAN_ENV_KEYS = [
  "REVIEWER_UID",
  "REVIEWER_VAULT_PASSPHRASE",
  "REVIEWER_COUNTERPART_UID",
  "REVIEWER_COUNTERPART_VAULT_PASSPHRASE",
  "HUSHH_OPERATOR_COUNTERPART_UID",
  "HUSHH_OPERATOR_COUNTERPART_EMAIL",
  "HUSHH_OPERATOR_COUNTERPART_VAULT_PASSPHRASE",
  "HUSHH_OPERATOR_FIREBASE_SIGNER_SA",
  "NEXT_PUBLIC_FIREBASE_API_KEY",
  "NEXT_PUBLIC_FIREBASE_PROJECT_ID",
  "HUSHH_TEST_SURFACE_IPHONE_UID",
  "HUSHH_TEST_SURFACE_IPHONE_EMAIL",
  "HUSHH_TEST_SURFACE_IPHONE_VAULT_PASSPHRASE",
  "HUSHH_TEST_SURFACE_IPHONE_ENV",
  "HUSHH_TEST_SURFACE_BROWSER_UID",
  "HUSHH_TEST_SURFACE_BROWSER_EMAIL",
  "HUSHH_TEST_SURFACE_BROWSER_ENV",
] as const;

describe("non-prod operator Firebase ADC session bootstrap", () => {
  let fixtureRoot = "";
  let envFile = "";
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    fixtureRoot = mkdtempSync(path.join(tmpdir(), "hushh-mint-firebase-"));
    envFile = path.join(fixtureRoot, ".env.local");
    for (const key of CLEAN_ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    rmSync(fixtureRoot, { recursive: true, force: true });
    for (const key of CLEAN_ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  it("hard fails closed on prod, hushh-pda, non-allowlisted projects, and cross-project signers", () => {
    expect(() => assertNonProdFirebaseTarget({ env: "prod" })).toThrow(/Refused:.*production/i);
    expect(() => assertNonProdFirebaseTarget({ env: "production" })).toThrow(/Refused:.*production/i);
    expect(() => assertNonProdFirebaseTarget({ env: "hushh-pda" })).toThrow(/Refused:.*production/i);
    expect(() => assertNonProdFirebaseTarget({ env: "staging" })).toThrow(/Refused:.*unsupported/i);
    expect(() => assertNonProdFirebaseTarget({ env: "" })).toThrow(/Refused:.*missing target environment/i);

    expect(() => assertNonProdFirebaseTarget({ env: "uat", projectId: "hushh-pda" })).toThrow(
      /Refused:.*hushh-pda.*forbidden/i,
    );
    expect(() => assertNonProdFirebaseTarget({ env: "dev", projectId: "hushh-pda" })).toThrow(
      /Refused:.*hushh-pda.*forbidden/i,
    );
    expect(() => assertNonProdFirebaseTarget({ env: "uat", projectId: "some-other-project" })).toThrow(
      /Refused:.*not in the non-prod allowlist/i,
    );
    expect(() => assertNonProdFirebaseTarget({ env: "dev", projectId: "hushh-pda-uat" })).toThrow(
      /Refused:.*does not match target environment/i,
    );
    expect(() =>
      assertNonProdFirebaseTarget({
        env: "uat",
        signerServiceAccount: "firebase-adminsdk-fbsvc@hushh-pda.iam.gserviceaccount.com",
      }),
    ).toThrow(/Refused:.*signer service account project/i);
    expect(() =>
      assertNonProdFirebaseTarget({
        env: "dev",
        signerServiceAccount: "firebase-adminsdk-fbsvc@hushh-pda-uat.iam.gserviceaccount.com",
      }),
    ).toThrow(/Refused:.*signer service account project/i);

    expect(assertNonProdFirebaseTarget({ env: "dev" })).toEqual({
      env: "dev",
      projectId: "hushh-pda-dev",
      signerServiceAccount: "firebase-adminsdk-fbsvc@hushh-pda-dev.iam.gserviceaccount.com",
    });
    expect(assertNonProdFirebaseTarget({ env: "uat" })).toEqual({
      env: "uat",
      projectId: "hushh-pda-uat",
      signerServiceAccount: "firebase-adminsdk-fbsvc@hushh-pda-uat.iam.gserviceaccount.com",
    });
  });

  it("refuses a surface pinned to prod even when --env uat is passed", () => {
    writeFileSync(
      envFile,
      [
        "HUSHH_TEST_SURFACE_IPHONE_UID=prod_phone_uid",
        "HUSHH_TEST_SURFACE_IPHONE_EMAIL=operator@example.com",
        "HUSHH_TEST_SURFACE_IPHONE_ENV=prod",
        "",
      ].join("\n"),
    );

    expect(() =>
      resolveBootstrapTarget({ surface: "IPHONE", env: "uat", envFiles: [envFile] }),
    ).toThrow(/Refused: surface IPHONE is configured for production/);
  });

  it("enforces strict UID and email validation and supports --dry-run with zero ADC/network calls", async () => {
    writeFileSync(
      envFile,
      [
        "HUSHH_TEST_SURFACE_IPHONE_UID=iphone_uid_123",
        "HUSHH_TEST_SURFACE_IPHONE_EMAIL=operator@example.com",
        "HUSHH_TEST_SURFACE_IPHONE_VAULT_PASSPHRASE=never-echo-this-passphrase",
        "HUSHH_TEST_SURFACE_IPHONE_ENV=uat",
        "",
      ].join("\n"),
    );

    const execFileSyncMock = vi.fn();
    const fetchMock = vi.fn();

    const result = await mintOperatorFirebaseSession({
      surface: "IPHONE",
      env: "uat",
      dryRun: true,
      envFiles: [envFile],
      execFileSyncImpl: execFileSyncMock,
      fetchImpl: fetchMock,
    });

    expect(execFileSyncMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      ok: true,
      dryRun: true,
      env: "uat",
      projectId: "hushh-pda-uat",
      signerServiceAccount: "firebase-adminsdk-fbsvc@hushh-pda-uat.iam.gserviceaccount.com",
      subjectType: "surface",
      surface: "IPHONE",
      uid: "iphone_uid_123",
      email: "operator@example.com",
      customToken: "",
      idToken: "",
    });

    writeFileSync(
      envFile,
      [
        "HUSHH_TEST_SURFACE_IPHONE_UID=bad uid with spaces",
        "HUSHH_TEST_SURFACE_IPHONE_EMAIL=operator@example.com",
        "",
      ].join("\n"),
    );
    await expect(
      mintOperatorFirebaseSession({
        surface: "IPHONE",
        env: "dev",
        dryRun: true,
        envFiles: [envFile],
      }),
    ).rejects.toThrow(/HUSHH_TEST_SURFACE_IPHONE_UID must be/);

    writeFileSync(
      envFile,
      [
        "HUSHH_TEST_SURFACE_IPHONE_UID=iphone_uid_123",
        "HUSHH_TEST_SURFACE_IPHONE_EMAIL=invalid-email",
        "",
      ].join("\n"),
    );
    await expect(
      mintOperatorFirebaseSession({
        surface: "IPHONE",
        env: "dev",
        dryRun: true,
        envFiles: [envFile],
      }),
    ).rejects.toThrow(/HUSHH_TEST_SURFACE_IPHONE_EMAIL must be a valid email/);
  });

  it("mints a non-prod custom token and optional ID token via ADC + IAM signJwt without exposing tokens in safe summary", async () => {
    writeFileSync(
      envFile,
      [
        "HUSHH_OPERATOR_COUNTERPART_UID=counterpart_uid_789",
        "HUSHH_OPERATOR_COUNTERPART_EMAIL=counterpart@example.com",
        "HUSHH_OPERATOR_COUNTERPART_VAULT_PASSPHRASE=super-secret-passphrase",
        "NEXT_PUBLIC_FIREBASE_PROJECT_ID=hushh-pda-dev",
        "NEXT_PUBLIC_FIREBASE_API_KEY=synthetic-dev-web-api-key",
        "",
      ].join("\n"),
    );

    const adcAccessToken = "ya29.synthetic-adc-access-token";
    const signedCustomToken = "eyJ.synthetic.custom.token";
    const exchangedIdToken = "eyJ.synthetic.id.token";
    const exchangedRefreshToken = "synthetic-refresh-token";

    const execFileSyncMock = vi.fn().mockReturnValue(`${adcAccessToken}\n`);
    const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn().mockImplementation(async (url: string, init: RequestInit) => {
      const parsedBody = JSON.parse(String(init.body || "{}")) as Record<string, unknown>;
      calls.push({
        url,
        headers: (init.headers || {}) as Record<string, string>,
        body: parsedBody,
      });

      if (url.includes("/accounts:lookup")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            users: [{ localId: "counterpart_uid_789", email: "counterpart@example.com", disabled: false }],
          }),
        };
      }
      if (url.includes(":signJwt")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ signedJwt: signedCustomToken, keyId: "key-1" }),
        };
      }
      if (url.includes("/accounts:signInWithCustomToken")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            idToken: exchangedIdToken,
            refreshToken: exchangedRefreshToken,
            expiresIn: "3600",
            localId: "counterpart_uid_789",
          }),
        };
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const session = await mintOperatorFirebaseSession({
      account: "counterpart",
      env: "dev",
      exchangeIdToken: true,
      envFiles: [envFile],
      execFileSyncImpl: execFileSyncMock,
      fetchImpl: fetchMock,
      nowSeconds: 1_700_000_000,
    });

    expect(calls).toHaveLength(3);
    expect(calls[0]?.url).toBe("https://identitytoolkit.googleapis.com/v1/projects/hushh-pda-dev/accounts:lookup");
    expect(calls[0]?.headers["x-goog-user-project"]).toBe("hushh-pda-dev");
    expect(calls[0]?.headers.Authorization).toBe(`Bearer ${adcAccessToken}`);

    expect(calls[1]?.url).toBe(
      "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/firebase-adminsdk-fbsvc%40hushh-pda-dev.iam.gserviceaccount.com:signJwt",
    );
    const jwtPayload = JSON.parse(String(calls[1]?.body.payload || "{}")) as Record<string, unknown>;
    expect(jwtPayload).toEqual({
      iss: "firebase-adminsdk-fbsvc@hushh-pda-dev.iam.gserviceaccount.com",
      sub: "firebase-adminsdk-fbsvc@hushh-pda-dev.iam.gserviceaccount.com",
      aud: "https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit",
      iat: 1_700_000_000,
      exp: 1_700_003_600,
      uid: "counterpart_uid_789",
    });

    expect(calls[2]?.url).toContain("https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=");
    expect(session.customToken).toBe(signedCustomToken);
    expect(session.idToken).toBe(exchangedIdToken);

    const safeJson = JSON.stringify(formatSafeSummary(session));
    expect(safeJson).toContain('"mintedCustomToken":true');
    expect(safeJson).toContain('"exchangedIdToken":true');
    expect(safeJson).not.toContain(adcAccessToken);
    expect(safeJson).not.toContain(signedCustomToken);
    expect(safeJson).not.toContain(exchangedIdToken);
    expect(safeJson).not.toContain(exchangedRefreshToken);
    expect(safeJson).not.toContain("super-secret-passphrase");
    expect(safeJson).not.toContain("synthetic-dev-web-api-key");
  });

  it("refuses email mismatch during account lookup and scrubs HTTP failure errors", async () => {
    writeFileSync(
      envFile,
      [
        "HUSHH_TEST_SURFACE_IPHONE_UID=iphone_uid_123",
        "HUSHH_TEST_SURFACE_IPHONE_EMAIL=expected@example.com",
        "",
      ].join("\n"),
    );

    const execFileSyncMock = vi.fn().mockReturnValue("ya29.secret-adc-token\n");
    const mismatchFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        users: [{ localId: "iphone_uid_123", email: "other@example.com", disabled: false }],
      }),
    });

    await expect(
      mintOperatorFirebaseSession({
        surface: "IPHONE",
        env: "uat",
        envFiles: [envFile],
        execFileSyncImpl: execFileSyncMock,
        fetchImpl: mismatchFetch,
      }),
    ).rejects.toThrow(/configured email does not match Firebase account email/);

    const failedSignFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      text: async () => "should-never-appear-in-error",
    });

    let caught: unknown;
    try {
      await mintOperatorFirebaseSession({
        surface: "IPHONE",
        env: "uat",
        verifyAccount: false,
        envFiles: [envFile],
        execFileSyncImpl: execFileSyncMock,
        fetchImpl: failedSignFetch,
      });
    } catch (error) {
      caught = error;
    }
    expect(String(caught)).toContain("HTTP 403");
    expect(String(caught)).not.toContain("ya29.secret-adc-token");
    expect(String(caught)).not.toContain("should-never-appear-in-error");
  });

  it("CLI refuses prod fail-closed and emits safe dry-run metadata with zero secret leakage", () => {
    const prodRun = spawnSync(
      process.execPath,
      [CLI_PATH, "--surface", "IPHONE", "--env", "prod", "--dry-run"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: fixtureRoot,
          HUSHH_TEST_SURFACE_IPHONE_UID: "iphone_uid_123",
          HUSHH_TEST_SURFACE_IPHONE_EMAIL: "operator@example.com",
          HUSHH_TEST_SURFACE_IPHONE_VAULT_PASSPHRASE: "cli-secret-passphrase",
        },
      },
    );
    expect(prodRun.status).toBe(1);
    expect(prodRun.stderr).toMatch(/Refused:.*production/i);
    expect(prodRun.stdout).toBe("");
    expect(prodRun.stderr).not.toContain("cli-secret-passphrase");

    const prodProjectRun = spawnSync(
      process.execPath,
      [CLI_PATH, "--surface", "IPHONE", "--env", "uat", "--project", "hushh-pda", "--dry-run"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: fixtureRoot,
          HUSHH_TEST_SURFACE_IPHONE_UID: "iphone_uid_123",
          HUSHH_TEST_SURFACE_IPHONE_EMAIL: "operator@example.com",
          HUSHH_TEST_SURFACE_IPHONE_VAULT_PASSPHRASE: "cli-secret-passphrase",
        },
      },
    );
    expect(prodProjectRun.status).toBe(1);
    expect(prodProjectRun.stderr).toMatch(/Refused:.*hushh-pda.*forbidden/i);
    expect(prodProjectRun.stderr).not.toContain("cli-secret-passphrase");

    const dryRun = spawnSync(
      process.execPath,
      [CLI_PATH, "--surface", "IPHONE", "--env", "uat", "--dry-run"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: fixtureRoot,
          HUSHH_TEST_SURFACE_IPHONE_UID: "iphone_uid_123",
          HUSHH_TEST_SURFACE_IPHONE_EMAIL: "operator@example.com",
          HUSHH_TEST_SURFACE_IPHONE_VAULT_PASSPHRASE: "cli-secret-passphrase",
        },
      },
    );
    expect(dryRun.status).toBe(0);
    expect(dryRun.stderr).toBe("");
    expect(dryRun.stdout).not.toContain("cli-secret-passphrase");
    const parsed = JSON.parse(dryRun.stdout) as Record<string, unknown>;
    expect(parsed).toEqual({
      ok: true,
      dryRun: true,
      env: "uat",
      projectId: "hushh-pda-uat",
      signerServiceAccount: "firebase-adminsdk-fbsvc@hushh-pda-uat.iam.gserviceaccount.com",
      subjectType: "surface",
      surface: "IPHONE",
      account: "",
      uid: "iphone_uid_123",
      email: "operator@example.com",
      verifiedAccount: false,
      mintedCustomToken: false,
      exchangedIdToken: false,
      expiresIn: "",
    });
  });
});
