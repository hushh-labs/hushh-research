import { withDeadline } from "@/lib/utils/with-deadline";

export const BANK_REVOCATION_BEFORE_ERASURE_DEADLINE_MS = 8_000;

export type BankRevocationBeforeErasureResult = {
  revoked: number;
  failed: number;
  skipped: boolean;
  reason?: "no_vault_key" | "partial_failure" | "unavailable" | "timeout";
};

function isCancelled(isCurrent: (() => boolean) | undefined): boolean {
  return isCurrent?.() === false;
}

/**
 * Best-effort, bounded Plaid cleanup before erasing or resetting the account.
 *
 * Deleting or resetting an account must never be blocked by Plaid errors or a
 * failed financial-domain read (matching locked-vault deletion and store/GDPR
 * deletion rules). Attempt revocation with a short deadline, log counts only
 * on failure, and proceed unless the session owner changed or cancelled.
 */
export async function revokeVaultBanksBeforeErasure(params: {
  userId: string;
  vaultKey: string | null | undefined;
  vaultOwnerToken: string;
  isCurrent?: () => boolean;
}): Promise<BankRevocationBeforeErasureResult> {
  if (isCancelled(params.isCurrent)) {
    throw new Error("Account deletion cancelled before submission.");
  }
  if (!params.vaultKey) {
    return { revoked: 0, failed: 0, skipped: true, reason: "no_vault_key" };
  }
  // Fence late worker writes (such as recoverPendingSeals.writePending) once
  // the deadline expires or this call returns, even when reset keeps the
  // signed-in owner active and params.isCurrent stays true.
  let active = true;
  const workerIsCurrent = () => active && !isCancelled(params.isCurrent);
  try {
    const { revokeAllVaultPlaidAtPlaid } = await import("@/lib/finance/plaid-vault/vault-sync");
    if (isCancelled(params.isCurrent)) {
      throw new Error("Account deletion cancelled before submission.");
    }
    const outcome = await withDeadline(
      revokeAllVaultPlaidAtPlaid({
        userId: params.userId,
        vaultKey: params.vaultKey,
        vaultOwnerToken: params.vaultOwnerToken,
        isCurrent: workerIsCurrent,
      }),
      Date.now() + BANK_REVOCATION_BEFORE_ERASURE_DEADLINE_MS,
    );
    if (isCancelled(params.isCurrent)) {
      throw new Error("Account deletion cancelled before submission.");
    }
    if (outcome.failed > 0) {
      console.warn(
        `[account-erasure] Proceeding despite incomplete Plaid disconnect (revoked=${outcome.revoked}, failed=${outcome.failed})`,
      );
      return {
        revoked: outcome.revoked,
        failed: outcome.failed,
        skipped: false,
        reason: "partial_failure",
      };
    }
    return { revoked: outcome.revoked, failed: 0, skipped: false };
  } catch (error) {
    if (isCancelled(params.isCurrent)) {
      throw error instanceof Error
        ? error
        : new Error("Account deletion cancelled before submission.");
    }
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    console.warn(
      `[account-erasure] Proceeding without Plaid disconnect (${timedOut ? "timeout" : "unavailable"})`,
    );
    return {
      revoked: 0,
      failed: -1,
      skipped: true,
      reason: timedOut ? "timeout" : "unavailable",
    };
  } finally {
    active = false;
  }
}
