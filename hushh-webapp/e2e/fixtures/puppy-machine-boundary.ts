// Only machine I/O is replaced. Render the actual sheet, notices and Radix controls.
export { isMarketInsightsEmptyError, MarketNewsSnapshotChangedError } from "@/lib/services/market-errors";
export const isLocalHost = () => true;
export const usePuppyLink = () => location.hash === "#pairing" ? { state: "unlinked", device: null, activeCount: 0 }
  : location.hash.includes("offline=1") ? { state: "quiet", device: { id: "layout-device" }, activeCount: 1 }
  : location.hash.includes("?more=") ? { state: "live", device: { id: "layout-device" }, activeCount: 1 } : null;
export async function fetchPuppyResources() {
  return { configured: true, reachable: true,
    agent: { model: "google/gemma-4-12b", on_device: true, on_device_gate: true },
    machine: { ram_used_pct: 41.2, disk_free_gb: 54.7 },
    link: location.hash === "#expired" ? { session: "expired", remedy: "/synthetic-reconnect-command-with-a-deliberately-long-unbroken-device-reference" } : { session: "ok" } };
}
export async function fetchPuppyJobs() { return { configured: true, reachable: true, jobs: [] }; }
export async function refreshPuppyLink() {}
export const puppyConnectCommand = () => "/hussh-one connect dev";
export const PUPPY_ONE_INSTALL_URL = "https://example.test/puppy-one";
export async function setPuppyJobPaused() { return { ok: true }; }

export async function fetchPuppyModelOptions() { throw new Error("Model execution is outside this layout fixture"); }
export async function assignPuppyModel() { throw new Error("Model assignment is outside this layout fixture"); }

export const PUPPY_INFERENCE_DEADLINE_MS = 120_000;
export const PUPPY_TURN_DEADLINE_MS = 240_000;
export const useAuth = () => ({ userId: "layout-owner" });
export const useVault = () => ({ vaultOwnerToken: "layout-only" });
export const pendingRevocations = async () => [];
export const ApiService = {
  getPersonalAgentStatus: async () => ({ state: "active", hushhId: "layout-pod" }),
  getPodMemoryStatus: async () => null,
};
