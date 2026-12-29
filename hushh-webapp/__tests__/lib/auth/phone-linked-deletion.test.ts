import type { User } from "firebase/auth";
import { afterEach, describe, expect, it, vi } from "vitest";
import { confirmLinkedDeletion, type LinkedDeletionPorts } from "@/lib/auth/phone-linked-deletion";
import { AccountIdentityService } from "@/lib/services/account-identity-service";
import { ApiError, apiErrorCode } from "@/lib/services/api-client";
import { PhoneRecoveryService } from "@/lib/services/phone-recovery-service";

const user = { uid: "owner" } as User;
const input = { operationId: "op-1", phoneNumber: "+16505550101" };
const verified = { user_id: "owner", phone_number: "+16505550101", phone_verified: true };

function ports(retained: { token: string; userId: string; epoch: number } | null = { token: "sms-proof", userId: "owner", epoch: 3 }) {
  return { user: () => user, retained: () => retained, isCurrent: () => true, requireOwner: vi.fn(), finalize: vi.fn() } satisfies LinkedDeletionPorts;
}

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe("confirmLinkedDeletion", () => {
  it.each([undefined, "123456"])("does not claim or finalize after a retired visit (fixture code: %s)", async testCode => {
    let active = true;
    let finish!: (receipt: { operation_id: string; state: "admitted" }) => void;
    vi.spyOn(PhoneRecoveryService, "confirmLinkedDeletion").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const claim = vi.spyOn(AccountIdentityService, "claimCurrentUserPhone").mockResolvedValue(verified as never);
    const start = vi.spyOn(AccountIdentityService, "startUatTestPhoneVerification");
    const owner = { ...ports(), isCurrent: () => active };
    const pending = confirmLinkedDeletion({ ...input, testCode }, owner);
    active = false;
    finish({ operation_id: "op-1", state: "admitted" });
    await expect(pending).rejects.toThrow();
    expect(claim).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(owner.finalize).not.toHaveBeenCalled();
  });

  it("does not claim after a newer phone proof replaces the original", async () => {
    let proof = { token: "sms-proof", userId: "owner", epoch: 3 };
    let finish!: (receipt: { operation_id: string; state: "admitted" }) => void;
    vi.spyOn(PhoneRecoveryService, "confirmLinkedDeletion").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const claim = vi.spyOn(AccountIdentityService, "claimCurrentUserPhone").mockResolvedValue(verified as never);
    const owner = { ...ports(), retained: () => proof };
    const pending = confirmLinkedDeletion(input, owner);
    proof = { token: "new-proof", userId: "owner", epoch: 4 };
    finish({ operation_id: "op-1", state: "admitted" });
    await expect(pending).rejects.toThrow();
    expect(claim).not.toHaveBeenCalled();
    expect(owner.finalize).not.toHaveBeenCalled();
  });

  it("checks an uncertain deletion by status without re-sending confirmation", async () => {
    const confirm = vi.spyOn(PhoneRecoveryService, "confirmLinkedDeletion").mockResolvedValue({ operation_id: "op-1", state: "admitted" });
    const status = vi.spyOn(PhoneRecoveryService, "linkedDeletionStatus").mockResolvedValue({ operation_id: "op-1", state: "admitted" });
    vi.spyOn(AccountIdentityService, "claimCurrentUserPhone").mockResolvedValue(verified as never);
    const owner = ports(null);
    expect(apiErrorCode(await confirmLinkedDeletion({ ...input, readbackOnly: true }, owner).catch(error => error))).toBe("PHONE_LINKED_CLAIM_REQUIRED");
    expect(owner.finalize).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledOnce();
    expect(confirm).not.toHaveBeenCalled();
  });

  it.each(["prepared", "not-found", "confirm-not-found", "confirm-server-error", "status-unavailable"])("keeps an uncertain %s result unconfirmed", async state => {
    vi.useFakeTimers();
    const confirm = vi.spyOn(PhoneRecoveryService, "confirmLinkedDeletion");
    const status = vi.spyOn(PhoneRecoveryService, "linkedDeletionStatus");
    if (state === "prepared") status.mockResolvedValue({ operation_id: "op-1", state: "prepared" });
    else status.mockRejectedValue(new ApiError("unavailable", 503, { code: state === "status-unavailable" ? "ACCOUNT_DELETE_VERIFICATION_UNAVAILABLE" : "PHONE_LINKED_DELETION_NOT_FOUND" }));
    if (state === "confirm-not-found") confirm.mockRejectedValue(new ApiError("missing", 404, { code: "PHONE_LINKED_DELETION_NOT_FOUND" }));
    if (state === "confirm-server-error") confirm.mockRejectedValue(new ApiError("unavailable", 503, { code: "UPSTREAM_FAILED" }));
    const confirming = state.startsWith("confirm-");
    const pending = confirmLinkedDeletion({ ...input, readbackOnly: !confirming }, ports()).catch(error => error);
    await vi.runAllTimersAsync();
    expect(apiErrorCode(await pending)).toBe("PHONE_LINKED_DELETION_SUPPORT_REQUIRED");
    expect(confirm).toHaveBeenCalledTimes(confirming ? 1 : 0);
  });

  it("reads a lost response back instead of re-sending the deletion, then requires fresh verification", async () => {
    vi.useFakeTimers();
    const confirm = vi.spyOn(PhoneRecoveryService, "confirmLinkedDeletion").mockRejectedValue(new TypeError("Failed to fetch"));
    const status = vi.spyOn(PhoneRecoveryService, "linkedDeletionStatus").mockResolvedValue({ operation_id: "op-1", state: "admitted" });
    const claim = vi.spyOn(AccountIdentityService, "claimCurrentUserPhone").mockResolvedValue(verified as never);
    const owner = ports();
    const result = confirmLinkedDeletion(input, owner).catch(error => error);
    await vi.runAllTimersAsync();
    expect(apiErrorCode(await result)).toBe("PHONE_LINKED_CLAIM_REQUIRED");
    expect(confirm).toHaveBeenCalledOnce();
    expect(status).toHaveBeenCalledOnce();
    expect(claim).not.toHaveBeenCalled();
    expect(owner.requireOwner).toHaveBeenCalledWith("owner", 3);
    expect(owner.finalize).not.toHaveBeenCalled();
  });

  it("uses a new configured-test challenge after deletion without claiming the spent SMS proof", async () => {
    vi.spyOn(PhoneRecoveryService, "confirmLinkedDeletion").mockResolvedValue({ operation_id: "op-1", state: "admitted" });
    const start = vi.spyOn(AccountIdentityService, "startUatTestPhoneVerification").mockResolvedValue({
      success: true, eligible: true, verification_id: "fresh-test-challenge",
    } as never);
    const confirm = vi.spyOn(AccountIdentityService, "confirmUatTestPhoneVerification").mockResolvedValue(verified as never);
    const claim = vi.spyOn(AccountIdentityService, "claimCurrentUserPhone");
    const owner = ports(null);
    await expect(confirmLinkedDeletion({ ...input, testCode: "123456" }, owner)).resolves.toBe(user);
    expect(start).toHaveBeenCalledExactlyOnceWith(user, input.phoneNumber, expect.any(Function));
    expect(confirm).toHaveBeenCalledExactlyOnceWith(user, {
      phoneNumber: input.phoneNumber, verificationCode: "123456", verificationId: "fresh-test-challenge",
    }, expect.any(Function));
    expect(claim).not.toHaveBeenCalled();
    expect(owner.finalize).toHaveBeenCalledExactlyOnceWith(user);
  });

  it("finishes with the number the server moved, without another code", async () => {
    vi.spyOn(PhoneRecoveryService, "confirmLinkedDeletion").mockResolvedValue({ operation_id: "op-1", state: "admitted" });
    const read = vi.spyOn(AccountIdentityService, "refreshCurrentUserIdentity").mockResolvedValue(verified as never);
    const owner = ports();
    await expect(confirmLinkedDeletion(input, owner)).resolves.toBe(user);
    expect(read).toHaveBeenCalledExactlyOnceWith(user, { readOnly: true, requireSuccess: true });
    expect(owner.finalize).toHaveBeenCalledExactlyOnceWith(user);
  });

  it("keeps a lost response that still reads back pending unconfirmed, never refused", async () => {
    vi.useFakeTimers();
    vi.spyOn(PhoneRecoveryService, "confirmLinkedDeletion").mockRejectedValue(new TypeError("Failed to fetch"));
    vi.spyOn(PhoneRecoveryService, "linkedDeletionStatus").mockResolvedValue({ operation_id: "op-1", state: "pending" });
    const claim = vi.spyOn(AccountIdentityService, "claimCurrentUserPhone");
    const result = confirmLinkedDeletion(input, ports()).catch(error => error);
    await vi.runAllTimersAsync();
    expect(apiErrorCode(await result)).toBe("PHONE_LINKED_DELETION_SUPPORT_REQUIRED");
    expect(claim).not.toHaveBeenCalled();
  });

  it("never reports a deletion when no holder was found and the claim failed", async () => {
    vi.spyOn(PhoneRecoveryService, "confirmLinkedDeletion").mockResolvedValue({ operation_id: "op-1", state: "refused", code: "PHONE_LINKED_ACCOUNT_NOT_FOUND" });
    vi.spyOn(AccountIdentityService, "claimCurrentUserPhone").mockRejectedValue(new ApiError("taken", 409, { code: "PHONE_TRANSFER_CONFIRMATION_REQUIRED" }));
    const failure = await confirmLinkedDeletion(input, ports()).catch(error => error);
    expect(apiErrorCode(failure)).toBe("PHONE_LINKED_ACCOUNT_NOT_FOUND");
    expect(failure.message).not.toMatch(/deleted|verify/i);
  });

  it("keeps a lost phone-claim response unconfirmed after deletion admission", async () => {
    vi.spyOn(PhoneRecoveryService, "confirmLinkedDeletion").mockResolvedValue({ operation_id: "op-1", state: "admitted" });
    vi.spyOn(AccountIdentityService, "startUatTestPhoneVerification").mockResolvedValue({ success: true, eligible: true, verification_id: "new-challenge" } as never);
    vi.spyOn(AccountIdentityService, "confirmUatTestPhoneVerification").mockRejectedValue(new TypeError("Failed to fetch"));
    const owner = ports();
    const failure = await confirmLinkedDeletion({ ...input, testCode: "123456" }, owner).catch(error => error);
    expect(apiErrorCode(failure)).toBe("PHONE_LINKED_CLAIM_UNCONFIRMED");
    expect(owner.finalize).not.toHaveBeenCalled();
  });

  it.each(["PHONE_LINKED_ACCOUNT_PROTECTED", "PHONE_LINKED_DELETION_STALE"])("never claims after a %s refusal", async code => {
    vi.spyOn(PhoneRecoveryService, "confirmLinkedDeletion").mockResolvedValue({ operation_id: "op-1", state: "refused", code });
    const claim = vi.spyOn(AccountIdentityService, "claimCurrentUserPhone");
    const owner = ports();
    const failure = await confirmLinkedDeletion(input, owner).catch(error => error);
    expect(apiErrorCode(failure)).toBe(code);
    expect(claim).not.toHaveBeenCalled();
    expect(owner.finalize).not.toHaveBeenCalled();
  });

  it("requires a proof for real numbers and reports an admitted deletion whose claim failed", async () => {
    const confirm = vi.spyOn(PhoneRecoveryService, "confirmLinkedDeletion").mockResolvedValue({ operation_id: "op-1", state: "admitted" });
    expect(apiErrorCode(await confirmLinkedDeletion(input, ports(null)).catch(error => error))).toBe("PHONE_LINKED_PROOF_REQUIRED");
    expect(confirm).not.toHaveBeenCalled();
    vi.spyOn(AccountIdentityService, "claimCurrentUserPhone").mockRejectedValue(new ApiError("taken", 409, { code: "PHONE_TRANSFER_CONFIRMATION_REQUIRED" }));
    const owner = ports();
    const failure = await confirmLinkedDeletion(input, owner).catch(error => error);
    expect(apiErrorCode(failure)).toBe("PHONE_LINKED_CLAIM_REQUIRED");
    expect(owner.finalize).not.toHaveBeenCalled();
  });
});
