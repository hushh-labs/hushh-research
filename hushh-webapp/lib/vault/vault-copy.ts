// Shared by the UI, native biometric prompts and service errors. Keep this module client independent.
export const VAULT_CREATE_TITLE = "Create your vault";
export const VAULT_UNLOCK_TITLE = "Unlock your vault";
export const VAULT_SETUP_REMINDER = VAULT_CREATE_TITLE + " to finish setup.";

export function vaultUnlockPrompt(reason: string): string {
  return VAULT_UNLOCK_TITLE + " " + reason;
}
