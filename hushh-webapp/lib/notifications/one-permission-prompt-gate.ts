import { getAuthSessionGeneration } from "@/lib/auth/session-owner";
import { snapshotVaultUnlockGeneration } from "@/lib/vault/session-epoch";

export type OnePermissionPromptKind = "push" | "email";

export type OnePermissionPromptClaimResult =
  | "claimed"
  | "blocked_by_prompt"
  | "blocked_by_dialog";

interface ClaimedPromptRecord {
  scopeKey: string;
  kind: OnePermissionPromptKind;
}

let activeClaim: ClaimedPromptRecord | null = null;

function buildScopeKey(ownerId: string | null | undefined): string {
  const normalizedOwner = ownerId?.trim() || "signed-in";
  const authGeneration = getAuthSessionGeneration() ?? 0;
  const vaultGeneration = snapshotVaultUnlockGeneration();
  return `${normalizedOwner}:${authGeneration}:${vaultGeneration}`;
}

function hasOtherOpenDialog(ownTestId?: string): boolean {
  if (typeof document === "undefined") return false;
  const openDialogs = document.querySelectorAll<HTMLElement>(
    '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]',
  );
  for (const dialog of openDialogs) {
    if (ownTestId && dialog.getAttribute("data-testid") === ownTestId) {
      continue;
    }
    return true;
  }
  return false;
}

/**
 * Shared visit-scoped gate for One's one-time permission modals
 * ("Allow notifications?" and "Allow email alerts?").
 *
 * Guarantees at most one permission prompt opens per owner visit/session,
 * prevents push and email prompts from stacking regardless of which finishes
 * reading first, and defers while any unrelated modal dialog is currently open.
 */
export function tryClaimOnePermissionPrompt(
  kind: OnePermissionPromptKind,
  ownerId: string | null | undefined,
  options?: { ownTestId?: string },
): OnePermissionPromptClaimResult {
  if (typeof window === "undefined") return "blocked_by_prompt";
  const scopeKey = buildScopeKey(ownerId);

  if (activeClaim && activeClaim.scopeKey !== scopeKey) {
    activeClaim = null;
  }

  if (activeClaim && activeClaim.kind !== kind) {
    return "blocked_by_prompt";
  }

  if (hasOtherOpenDialog(options?.ownTestId)) {
    return "blocked_by_dialog";
  }

  activeClaim = { scopeKey, kind };
  return "claimed";
}

export function getClaimedOnePermissionPrompt(
  ownerId: string | null | undefined,
): OnePermissionPromptKind | null {
  if (typeof window === "undefined" || !activeClaim) return null;
  const scopeKey = buildScopeKey(ownerId);
  return activeClaim.scopeKey === scopeKey ? activeClaim.kind : null;
}

/** Clears visit-scoped permission prompt state for isolated tests. */
export function resetOnePermissionPromptGate(): void {
  activeClaim = null;
}
