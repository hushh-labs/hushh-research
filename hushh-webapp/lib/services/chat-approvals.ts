import type { AlwaysAllowCategory } from "@/lib/agent/approval-policy";
import { snapshotValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";

export type ApprovalRecord = { revision: number; allowed: readonly AlwaysAllowCategory[] };
export type ApprovalChange = { revision: number; category: AlwaysAllowCategory | "all"; enabled: boolean };

export async function chatApprovals(owner: string, change?: ApprovalChange): Promise<ApprovalRecord> {
  const current = () => snapshotValidatedAuthSessionPrincipal()?.ownerId === owner;
  if (!current()) throw new Error("Owner changed.");
  const { ApiService } = await import("./api-service");
  const response = await ApiService.ownerPodRequest("agent-chat/approvals", {
    method: change ? "PUT" : "GET", signal: AbortSignal.timeout(5000), cache: "no-store",
    ...(change ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(change) } : {}),
  }, false, undefined, undefined, current);
  if (!response.ok) throw new Error("Preferences unavailable.");
  const data = await response.json();
  if (!current() || !Number.isSafeInteger(data?.revision) || data.revision < 0 || !Array.isArray(data.allowed))
    throw new Error("Preferences unavailable.");
  return data;
}
