import type { User } from "firebase/auth";
import { ApiError, apiErrorCode } from "@/lib/services/api-client";
import { AccountIdentityService } from "@/lib/services/account-identity-service";
import { requireUsablePhoneTestStart } from "@/lib/auth/phone-test-eligibility";
import { PhoneRecoveryService, type LinkedDeletionProof, type LinkedDeletionReceipt } from "@/lib/services/phone-recovery-service";

export type LinkedDeletionInput = {
  operationId: string;
  phoneNumber: string;
  testCode?: string;
  recheck?: boolean;
  readbackOnly?: boolean;
};
type RetainedProof = { token: string; userId: string; epoch: number } | null;
/** AuthProvider keeps identity authority; this module only sequences existing calls. */
export type LinkedDeletionPorts = {
  user: () => User | null;
  retained: () => RetainedProof;
  isCurrent?: () => boolean;
  requireOwner: (uid: string, epoch: number) => void;
  finalize: (user: User) => void;
};

// The review stays usable only for these; every other refusal spent its operation
// (and, for real numbers, its SMS proof), so the person verifies the number again.
const RETRYABLE = new Set(["UAT_PHONE_TEST_INVALID_CODE", "PHONE_LINKED_DELETION_SUPPORT_REQUIRED",
  "PHONE_LINKED_DELETION_PREPARED", "PHONE_RECOVERY_LIMIT_REACHED", "PHONE_RECOVERY_UNAVAILABLE",
  "PHONE_LINKED_DELETION_VERIFICATION_UNAVAILABLE", "PHONE_TRANSFER_PROVIDER_UNAVAILABLE"]);
const EXPIRED = new Set(["PHONE_LINKED_PROOF_REQUIRED", "PHONE_TRANSFER_STALE", "INVALID_PHONE_ID_TOKEN",
  "PHONE_LINKED_DELETION_FRESH_SMS_REQUIRED", "PHONE_LINKED_DELETION_EXPIRED"]);
const MESSAGES: Record<string, string> = {
  UAT_PHONE_TEST_INVALID_CODE: "That code isn’t right. Check it and try again.",
  PHONE_LINKED_DELETION_ATTEMPTS_EXCEEDED: "Too many wrong codes. Verify this number again.",
  PHONE_LINKED_DELETION_PROOF_ALREADY_USED: "That code was already used. Verify this number again.",
  PHONE_RECOVERY_LIMIT_REACHED: "Too many attempts. Try again in a few minutes.",
  PHONE_LINKED_DELETION_STALE: "That account changed. Verify this number again.",
  PHONE_LINKED_ACCOUNT_CHANGED: "That number’s account changed. Verify this number again.",
  PHONE_LINKED_ACCOUNT_PROTECTED: "This account can’t be deleted here.",
  PHONE_LINKED_DELETION_RECOVERY_REQUIRED: "Recover that account first, then delete it there.",
  ACCOUNT_DELETION_EXTERNAL_RESOURCES_REQUIRE_DEPROVISIONING: "That account has its own cloud setup. Delete it from that account.",
  ACCOUNT_DELETION_PAUSED: "Deletion is paused for a few minutes. Verify this number again to retry.",
  PHONE_TRANSFER_IN_PROGRESS: "A phone transfer is still finishing. Verify this number again in a moment.",
  PHONE_LINKED_DELETION_SUPPORT_REQUIRED: "We couldn’t confirm the deletion. Check again, or contact one@hushh.ai.",
  PHONE_LINKED_DELETION_PREPARED: "Couldn’t reach One. Try again.",
  PHONE_LINKED_CLAIM_REQUIRED: "That account is deleted. Send one more code to finish linking this number.",
  PHONE_LINKED_CLAIM_UNCONFIRMED: "We couldn’t confirm that this number was linked. Send a new code, or contact one@hushh.ai.",
  PHONE_LINKED_ACCOUNT_NOT_FOUND: "We couldn’t find an account to delete for this number. Recover your previous account or use a different number.",
};

/** The other account is gone; only linking is left, so the number form comes next. */
export function linkedDeletionNeedsClaim(code: string | null | undefined): boolean {
  return code === "PHONE_LINKED_CLAIM_REQUIRED" || code === "PHONE_LINKED_CLAIM_UNCONFIRMED";
}

// A new code can never change these, so the person goes back to the other choices.
const CHOOSE_ANOTHER_WAY = new Set(["PHONE_LINKED_ACCOUNT_NOT_FOUND", "PHONE_LINKED_ACCOUNT_PROTECTED",
  "PHONE_LINKED_DELETION_RECOVERY_REQUIRED", "ACCOUNT_DELETION_EXTERNAL_RESOURCES_REQUIRE_DEPROVISIONING"]);
export function linkedDeletionNeedsAnotherChoice(code: string | null | undefined): boolean {
  return CHOOSE_ANOTHER_WAY.has(code ?? "");
}

export function linkedDeletionNeedsFreshProof(code: string | null | undefined): boolean {
  return Boolean(code) && !RETRYABLE.has(code!);
}

export function linkedDeletionMessage(code: string | null | undefined): string {
  const known = MESSAGES[code ?? ""];
  if (known) return known;
  if (EXPIRED.has(code ?? "")) return "Your code expired. Verify this number again.";
  return linkedDeletionNeedsFreshProof(code)
    ? "Couldn’t delete the other account. Verify this number again to retry."
    : "Couldn’t delete the other account. Try again.";
}

function linkedError(code: string): ApiError {
  return new ApiError(linkedDeletionMessage(code), 409, { code });
}

const unsettled = (receipt: LinkedDeletionReceipt | null) => !receipt || ["prepared", "pending", "action_required"].includes(receipt.state);

/** Settle the deletion, then finish with the number the server moved under the same proof. */
export async function confirmLinkedDeletion(input: LinkedDeletionInput, ports: LinkedDeletionPorts): Promise<User> {
  const user = ports.user();
  if (!user) throw new Error("Sign in before verifying a phone number.");
  const readbackOnly = Boolean(input.recheck || input.readbackOnly);
  const retained = input.testCode || readbackOnly ? null : ports.retained();
  if (!input.testCode && !readbackOnly) {
    // AuthProvider's owner fence binds the retained proof to this signed-in attempt.
    try {
      if (!retained) throw new Error("No retained phone proof.");
      ports.requireOwner(retained.userId, retained.epoch);
    } catch {
      throw linkedError("PHONE_LINKED_PROOF_REQUIRED");
    }
  }
  const current = () => {
    if ((ports.isCurrent && !ports.isCurrent()) || ports.user()?.uid !== user.uid) return false;
    if (!retained) return Boolean(input.testCode || readbackOnly);
    if (ports.retained() !== retained) return false;
    try { ports.requireOwner(retained.userId, retained.epoch); return true; } catch { return false; }
  };
  if (!current()) throw new Error("Your account changed. Sign in again.");
  // Check again observes the original operation without resending its proof.
  // A typed refusal is definite; a lost response is read back, never re-sent.
  const proof: LinkedDeletionProof | null = readbackOnly
    ? null
    : input.testCode
      ? { test_code: input.testCode }
      : { phone_id_token: retained!.token };
  let readBack = readbackOnly;
  let receipt: LinkedDeletionReceipt | null = await (readbackOnly
    ? PhoneRecoveryService.linkedDeletionStatus(user, input.operationId, current)
    : PhoneRecoveryService.confirmLinkedDeletion(user, input.operationId, input.phoneNumber, proof!, current))
    .catch((error: unknown) => {
      const code = apiErrorCode(error);
      if (code && !readbackOnly && code !== "PHONE_LINKED_DELETION_NOT_FOUND" &&
          (!(error instanceof ApiError) || error.status < 500)) throw error;
      return null;
    });
  if (!current()) throw new Error("Your account changed. Sign in again.");
  for (let attempt = 0; attempt < 3 && unsettled(receipt); attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 1_000));
    if (!current()) throw new Error("Your account changed. Sign in again.");
    readBack = true;
    receipt = await PhoneRecoveryService.linkedDeletionStatus(user, input.operationId, current).catch(() => receipt);
  }
  if (!current()) throw new Error("Your account changed. Sign in again.");
  // A read-back that is still unsettled stays unconfirmed; it never reads as a refusal.
  if (unsettled(receipt)) throw linkedError("PHONE_LINKED_DELETION_SUPPORT_REQUIRED");
  const deleted = receipt!.state === "admitted";
  // A settled refusal never proves that Firebase released the number.
  if (!deleted && receipt!.code !== "PHONE_LINKED_ACCOUNT_NOT_FOUND") {
    throw linkedError(receipt!.code ?? `PHONE_LINKED_DELETION_${receipt!.state.toUpperCase()}`);
  }
  if (!input.testCode) {
    if (!deleted) throw linkedError("PHONE_LINKED_ACCOUNT_NOT_FOUND");
    if (!await numberMovedHere(user, input.phoneNumber, readBack ? 3 : 1, current)) throw linkedError("PHONE_LINKED_CLAIM_REQUIRED");
    ports.finalize(user);
    return user;
  }
  try {
    await claimTestNumber(user, input.phoneNumber, input.testCode, current);
  } catch (error) {
    if (!current()) throw error;
    // The claim may have committed before a network or server failure. Do not
    // turn an unknown outcome into a definite refusal or replay the proof.
    if (!(error instanceof ApiError) || error.status >= 500) throw linkedError("PHONE_LINKED_CLAIM_UNCONFIRMED");
    throw linkedError(deleted ? "PHONE_LINKED_CLAIM_REQUIRED" : "PHONE_LINKED_ACCOUNT_CHANGED");
  }
  if (!current()) throw new Error("Your account changed. Sign in again.");
  ports.finalize(user);
  return user;
}

/** Read-only: the server links the number while confirming. A lost response may read just ahead of it. */
async function numberMovedHere(user: User, phone: string, attempts: number, current: () => boolean): Promise<boolean> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, 1_000));
    if (!current()) break;
    const identity = await AccountIdentityService.refreshCurrentUserIdentity(user, { readOnly: true, requireSuccess: true }).catch(() => null);
    if (!current()) break;
    if (AccountIdentityService.hasVerifiedPhone(identity) && identity?.phone_number === phone) return true;
  }
  if (!current()) throw new Error("Your account changed. Sign in again.");
  return false;
}

async function claimTestNumber(user: User, phone: string, testCode: string, current: () => boolean): Promise<void> {
  const start = await AccountIdentityService.startUatTestPhoneVerification(user, phone, current);
  if (!current()) throw new Error("Your account changed. Sign in again.");
  requireUsablePhoneTestStart(start);
  if (!start?.eligible || !start.verification_id) throw new Error("Phone verification is unavailable.");
  const identity = await AccountIdentityService.confirmUatTestPhoneVerification(user,
    { phoneNumber: phone, verificationCode: testCode, verificationId: start.verification_id }, current);
  if (!current()) throw new Error("Your account changed. Sign in again.");
  if (!AccountIdentityService.hasVerifiedPhone(identity)) throw new Error("Phone verification could not be completed.");
}
