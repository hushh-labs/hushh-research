import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const source = readFileSync(
  join(process.cwd(), "components/gmail/gmail-receipts-page.tsx"),
  "utf8",
);
const profileSource = readFileSync(
  join(process.cwd(), "components/profile/profile-workspace-page.tsx"),
  "utf8",
);
const setupSource = readFileSync(join(process.cwd(), "app/one/setup/email/email-onboarding-setup-client.tsx"), "utf8");

function expectOwnerScopedKycIntake(pageSource: string, emailSetupSource: string) {
  expect(pageSource).toContain("verificationIntake?.ownerId === userId");
  expect(pageSource).toContain("verificationIntake?.vaultKey === vaultKey");
  expect(pageSource).toContain('const verificationDraft = verificationIntakeCurrent ? verificationIntake?.draft ?? "" : "";');
  expect(pageSource).toContain("const verificationDeferred = verificationIntakeCurrent ? verificationIntake?.deferred ?? false : false;");
  expect(emailSetupSource).toContain("identityStatus?.ownerId === userId && identityStatus?.vaultKey === vaultKey");
  expect(emailSetupSource).toContain("const identityPrefaceComplete = identityStatusCurrent && identityStatus?.complete;");
  expect(emailSetupSource).toContain("setResult(completed, false)");
  expect(emailSetupSource).toContain("key={userId}");
}

describe("Gmail workspace background loading contract", () => {
  it("hides previous-owner KYC drafts and intake completion synchronously on owner/key transitions", () => {
    expectOwnerScopedKycIntake(source, setupSource);
    expect(() => expectOwnerScopedKycIntake(source.replace(
      'const verificationDraft = verificationIntakeCurrent ? verificationIntake?.draft ?? "" : "";',
      'const verificationDraft = verificationIntake?.draft ?? "";',
    ), setupSource)).toThrow();
    expect(() => expectOwnerScopedKycIntake(source, setupSource.replace(
      "const identityPrefaceComplete = identityStatusCurrent && identityStatus?.complete;",
      "const identityPrefaceComplete = identityStatus?.complete;",
    ))).toThrow();
  });

  it("does not broaden backend receipt scanning into profile settings", () => {
    expect(profileSource).not.toContain("GmailReceiptsService.scanReceipts");
    expect(profileSource).not.toContain("receipt_live_scan_available");
    expect(profileSource).not.toContain("beginDeviceReceiptSyncAuthorization");
  });
});
