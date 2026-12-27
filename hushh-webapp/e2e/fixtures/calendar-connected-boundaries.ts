/** Browser QA boundaries only. The production workspace and typed transport remain real. */
export { isMarketInsightsEmptyError, MarketNewsSnapshotChangedError } from "../../lib/services/market-errors";
import { createContext, useSyncExternalStore } from "react";
import { advanceVaultSessionEpoch } from "../../lib/vault/session-epoch";

const listeners = new Set<() => void>();
let vaultSnapshot = {
  vaultOwnerToken: new URLSearchParams(globalThis.location.search).get("locked") === "1" ? null : "synthetic-calendar-owner-token",
  ownerTokenStatus: new URLSearchParams(globalThis.location.search).get("locked") === "1" ? "locked" : "valid",
};
export function authorizeSyntheticVault() {
  advanceVaultSessionEpoch();
  vaultSnapshot = { vaultOwnerToken: "synthetic-calendar-owner-token", ownerTokenStatus: "valid" };
  for (const listener of listeners) listener();
}
export function lockSyntheticVault() {
  advanceVaultSessionEpoch();
  vaultSnapshot = { vaultOwnerToken: null, ownerTokenStatus: "locked" };
  for (const listener of listeners) listener();
}
const getVaultOwnerToken = () => vaultSnapshot.vaultOwnerToken;

export function useVault() {
  const snapshot = useSyncExternalStore(listener => { listeners.add(listener); return () => listeners.delete(listener); }, () => vaultSnapshot);
  return { ...snapshot, getVaultOwnerToken, getVaultKey: () => (typeof location !== "undefined" && new URLSearchParams(location.search).has("vault") ? "synthetic-vault-key" : null) as string | null, isVaultUnlocked: Boolean(snapshot.vaultOwnerToken), retryOwnerTokenRenewal: async () => authorizeSyntheticVault() };
}
/** Screens that also work without the vault provider read the context itself; this fixture mounts none. */
export const VaultContext = createContext<ReturnType<typeof useVault> | null>(null);
export function useRouter() {
  return { push: () => {}, replace: () => {}, prefetch: () => {} };
}
// This fixture supplies its own synthetic Calendar provider, never a real owner pod.
export async function ownerContentIsPrivate() { return false; }
export async function privateAgentSpecialistTurn(): Promise<never> {
  throw new Error("Specialist turns are outside the Calendar fixture");
}
export function usePathname() { return "/one/calendar"; }
export function useSearchParams() { return new URLSearchParams(); }
export function getApiBaseUrl() { return globalThis.location.origin; }

export class ApiService {
  static apiFetch(path: string, init?: RequestInit) { return globalThis.fetch(path, init); }
  static async getPersonalAgentStatus() { return { hostingMode: "shared" }; }
  static async getPersonalAgentStatusForRouting() { return { hostingMode: "shared" }; }
}

/** Identity is synthetic; the fixture never initializes or signs in to Firebase. */
export class AuthService {
  static getCurrentUser() { return { uid: "synthetic-calendar-owner" }; }
}
