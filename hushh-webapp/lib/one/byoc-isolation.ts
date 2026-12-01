import { snapshotValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { ownerContentIsPrivate } from "@/lib/services/private-agent-specialist-chat";
import { snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

let inflightByocToken: object | null = null;
let inflightByocKey: string | null = null;
let inflightByocPromise: Promise<boolean> | null = null;

/**
 * True ONLY when the signed-in owner runs in an external customer-owned cloud
 * (`byoc`) or an unplaced/pending/unknown hosting state where standalone
 * workspace tabs that are not yet hosted inside the customer's cloud (such as
 * the standalone Finance / Kai workspace gate) must show their coming-soon gate.
 *
 * NEVER use this helper for Connector Custody (OAuth, Mail, Calendar, Drive,
 * Contacts, Plaid Vault, External MCP, Profile Connectors, or Agent One ADK).
 * All connector custody across both Confidential Sandbox (`hussh_pods`) and
 * External Private Cloud (`byoc`) is governed by `@/lib/one/connector-custody`.
 */
export async function ownerRequiresByocIsolation(): Promise<boolean> {
  const principal = snapshotValidatedAuthSessionPrincipal();
  const key = principal
    ? `${principal.firebaseUid}:${principal.ownerId}:${principal.generation}:${snapshotVaultSessionEpoch()}`
    : null;
  if (key && inflightByocKey === key && inflightByocPromise) {
    return inflightByocPromise;
  }
  const check = (async () => {
    if (!(await ownerContentIsPrivate())) return false;
    try {
      const { ApiService } = await import("@/lib/services/api-service");
      if (typeof ApiService?.getPersonalAgentStatus !== "function") return true;
      const status = await ApiService.getPersonalAgentStatus();
      if (status?.hostingMode === "hussh_pods" || status?.hostingMode === "shared") {
        return false;
      }
    } catch {
      // Fail closed to external-cloud isolation if status read fails after pod admission.
    }
    return true;
  })();
  if (key) {
    const token = {};
    inflightByocToken = token;
    inflightByocKey = key;
    const tracked = check.finally(() => {
      if (inflightByocToken === token) {
        inflightByocToken = null;
        inflightByocKey = null;
        inflightByocPromise = null;
      }
    });
    inflightByocPromise = tracked;
    return tracked;
  }
  return check;
}
