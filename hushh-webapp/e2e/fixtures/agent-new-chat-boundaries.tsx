// Synthetic identity/vault ports only. Workspace, drawer, reset, queue and
// informational AG-UI transport remain production code.
import { createContext, useState } from "react";

const user = { uid: "new-chat-test-owner", displayName: location.search.includes("long=1")
  ? "AlexandriaVeryLongPreferredFirstNameForChatLayoutVerification Owner"
  : "Test Owner", email: "owner@example.test", getIdToken: async () => "synthetic-id-token" };
export function useAuth() {
  const anonymous = location.search.includes("anonymous=1");
  return { user: anonymous ? null : user, userId: anonymous ? null : user.uid, loading: false, sessionVerificationRequired: false };
}
const vaultOwnerToken = "fixture-vault-owner";
const unlockedVault = {
  isVaultUnlocked: true,
  vaultKey: "12".repeat(32),
  vaultOwnerToken,
  tokenExpiresAt: null,
  getVaultOwnerToken: () => vaultOwnerToken,
};

const lockedVault = {
  isVaultUnlocked: false,
  vaultKey: null,
  vaultOwnerToken: null,
  tokenExpiresAt: null,
  getVaultOwnerToken: () => null,
};

export function useVault() {
  if (location.search.includes("vault=1")) return unlockedVault;
  return lockedVault;
}
export const VaultContext = createContext(null);
export function usePersonaState() {
  return { activePersona: "investor", primaryNavPersona: "investor", personaTransitionTarget: null, riaSetupAvailable: false, riaSwitchAvailable: false, riaOnboardingStatus: null, switchPersona: async () => {} };
}
const onboarding = { turns: [], shownTurns: new Map(), shownTurnTimes: new Map(), onCustomName: () => undefined, answerNameFromText: () => "ignored" as const, dailyTip: null };
export const useChatOnboarding = () => onboarding;
export const useGmailConnectorStatus = () => ({ status: null, loadingStatus: false, presentation: {} });
export const useRootChatDeferredReady = () => true;
const voiceReady = location.search.includes("bar=1");
export const useOneVoiceLiveEnabled = () => voiceReady;
export const useOneVoiceCommandsEnabled = () => false;
const readiness = voiceReady
  ? { status: "resolved", serverStatus: "ready", liveEnabled: true, model: "test", location: null, wsPath: "", microphoneOwner: "none" } as const
  : { status: "unknown", liveEnabled: false, model: null, location: null, wsPath: null, microphoneOwner: "none" } as const;
export const useOneVoiceReadiness = () => readiness;
export const useEffectiveAvatarUrl = () => null;
export const useOneDisplayName = () => "One";
export const useEntryWelcome = () => null;
export const ModelPreferenceService = { get: async () => ({ choices: [], effective_model: "test" }) };
const syntheticModelPreference = { choices: [], source: "owner_pod", effective_provider: "azure_openai", effective_model: "a-long-private-deployment-name", verification: "unverified" };
const ignoreModelChange = () => {};
export function useOneModelPreference() {
  const [model, setModel] = useState("gemini-helium");
  if (location.search.includes("switch=1")) {
    return {
      modelPreference: {
        user_id: user.uid, effective_model: model, effective_provider: "gemini",
        selected_model: model, source: "user", verification: "unverified",
        choices: [
          { model_id: "gemini-helium", label: "Gemini Helium", is_default: true, is_active: model === "gemini-helium" },
          { model_id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", is_default: false, is_active: model === "gemini-4-hydrogen" },
        ],
      },
      modelPreferenceSaving: false,
      handleOneModelChange(next: string, confirmed?: () => void) {
        setModel(next);
        confirmed?.();
      },
    };
  }
  return {
    modelPreference: location.search.includes("model=1") ? syntheticModelPreference : null,
    modelPreferenceSaving: false,
    handleOneModelChange: ignoreModelChange,
  };
}
const search = new URLSearchParams();
export const usePathname = () => "/";
export const useSearchParams = () => search;
export const useRouter = () => ({ push: () => {}, replace: () => {}, prefetch: () => {} });
export const AuthService = {
  getIdToken: async () => location.search.includes("anonymous=1") ? null : user.getIdToken(),
  getCurrentUser: () => location.search.includes("anonymous=1") ? null : user,
};
export const auth = null;
export const app = null;
export const prepareRecaptchaVerifier = () => { throw new Error("No authentication mutation in this fixture"); };
export const resetRecaptcha = () => {};
export const VaultUnlockDialog = () => null;
