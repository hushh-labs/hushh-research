// Synthetic owner and inert network boundaries; renders the production value-first A2UI onboarding hub.
import React from "react";
import { CACHE_KEYS as liveCacheKeys } from "../../lib/services/cache-service";
export { CACHE_TTL } from "../../lib/services/cache-service";
export { PkmDomainManifestError } from "../../lib/services/personal-knowledge-model-service";
export { isMarketInsightsEmptyError, MarketNewsSnapshotChangedError } from "../../lib/services/market-errors";
const noop = () => {};
const unavailable = async () => { throw new Error("Network disabled in layout fixture"); };
const router = { replace: noop, push: noop, prefetch: noop };
const params = new URLSearchParams();
let saved = true;
const listeners = new Set<(event: { type: string; key: string }) => void>();
window.addEventListener("fixture:ai-choice-saved", () => {
  saved = true;
  listeners.forEach((listener) => listener({ type: "set", key: "bootstrap:fixture" }));
});
export const useRouter = () => router;
export const usePathname = () => "/one/setup";
export const useSearchParams = () => params;
const authSnapshot = { user: { uid: "fixture", displayName: "Kushal" }, userId: "fixture", signOut: noop };
export const useAuth = () => authSnapshot;
export const VaultContext = React.createContext<unknown>(null);
export const useVault = () => ({ isVaultUnlocked: false, vaultKey: null, vaultOwnerToken: null, getVaultOwnerToken: () => null });
export const useInitialContacts = () => ({ ownerId: "fixture", status: "deferred", source: "google", result: null });
export const InitialContactsOnboardingService = { getSnapshot: () => ({ ownerId: null }), startSource: noop };
export const VaultUnlockDialog = ({ open }: { open: boolean }) => (open ? <div role="dialog">Create your vault</div> : null);
export const NativeTestBeacon = () => null;
export const usePublishVoiceSurfaceMetadata = noop;
export const getVoiceSurfaceMetadata = () => null;
export const useVoiceSurfaceMetadata = () => null;
export const useLocalOnboardingActionHandler = noop;
export const useOneConversationSession = () => noop;
export const notifyGeminiRuntimeConfigurationChanged = noop;
export const warmGeminiRuntimeConnection = unavailable;
export const acknowledgeOneSetupExit = async () => undefined;
export const PreVaultSensitiveDraftService = { finalizeForVault: async () => undefined, hasFinanceIntent: () => false };
export const FinanceSetupDraftService = { finalizeForVault: async () => undefined };
export const PostUnlockSyncService = { run: async () => undefined };
export const PreVaultUserStateService = {
  getCachedBootstrapState: () => ({ saved, oneRuntimeSetupChoice: "hushh_managed_vertex", phoneVerified: true }),
  hasOneCloudProject: () => true,
  hasOneRuntimeChoice: (value: { saved: boolean }) => value.saved,
  markOneRuntimeChoice: async () => ({ saved: true, oneRuntimeSetupChoice: "hushh_managed_vertex", phoneVerified: true }),
  syncOneChatOnboarding: async () => ({}),
  bootstrapState: async () => ({ saved, oneRuntimeSetupChoice: "hushh_managed_vertex", phoneVerified: true }),
};
export const CACHE_KEYS = { ...liveCacheKeys, PRE_VAULT_BOOTSTRAP: (id: string) => `bootstrap:${id}` };
export const CacheService = {
  getInstance: () => ({
    subscribe: (listener: (event: { type: string; key: string }) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  }),
};
/* eslint-disable @next/next/no-img-element -- Browser fixture preserves image geometry. */
export default function DefaultBoundary(props: Record<string, unknown>) {
  if ("href" in props) {
    const { href, children, ...rest } = props as React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string };
    return <a href={href} {...rest}>{children}</a>;
  }
  const { alt = "", unoptimized: _unoptimized, ...imgProps } = props as React.ImgHTMLAttributes<HTMLImageElement> & { unoptimized?: boolean };
  return <img alt={alt} {...imgProps} />;
}

export const resolveKaiOnboardingCompletion = () => false;

export const AccountIdentityService = {
  peekCachedIdentity: () => ({ data: { phone_verified: true }, isStale: false }),
  refreshCurrentUserIdentity: async () => ({ phone_verified: true }),
  hasVerifiedPhone: () => true,
};
export const useCapabilitySetupStates = () => ({ byId: {}, isLoading: false, isEnriching: false });
export const ApiService = {
  getByocSetupStatus: async () => ({ status: "idle" }),
  getPersonalAgentStatus: async () => ({ hostingMode: "hussh_pods", deploymentTarget: "ace", state: "active" }),
  selectHostedCloud: async () => ({ status: "selected" }),
};
export const OneAgentPresence = () => null;
export const ownerChatMemory = unavailable;
export const PublicProfileDiscoveryCard = () => null;

export const BufferHandoffScreen = () => null;
export const GuidedConnectionScreen = () => null;
export const VaultExplainerScreens = () => null;
export const migrateOnboardingBuffer = unavailable;
export const isPersonalAgentReadyFromCachedFeed = () => false;

export const saveOneName = async () => true;
export const saveOwnerStyleSettings = async () => true;
export const clearCoreAgentMarkdownCache = noop;
export const clearAgentPkmContext = noop;
export const warmAgentPkmContext = async () => undefined;

export const GEMINI_RUNTIME_CREDENTIAL_REF = "pkm:runtime_secrets.llm.gemini_api_key";
export const PersonalKnowledgeModelService = { loadRuntimeSecret: unavailable };
export const AI_ACTIVE_CONFIG_ID_REF = "pkm:runtime_secrets.llm.active_configuration_id";
export const AI_BYOK_CONFIGS_REF = "pkm:runtime_secrets.llm.byok_configurations";
export const parseSavedAiConfigurations = () => [];
export const hasSavedAzureKey = unavailable;
export const hasSavedOpenAiKey = unavailable;
export const loadSelectedAiProvider = unavailable;

export const useMarketingPreference = () => ({
  value: { enabled: true, frequency: "weekly" },
  enabledDraft: true,
  frequencyDraft: "weekly",
  showFrequency: true,
  loading: false,
  busy: false,
  error: null,
  saved: false,
  save: unavailable,
  edit: noop,
  refresh: unavailable,
});
