/**
 * Unified PKM governance posture for encrypted Vault items (Website Logins,
 * Wallet Payment Cards, API Keys / Tokens, and Identity Docs / Secure Notes).
 *
 * Stored exclusively inside the client-side encrypted PKM domain blob (`secrets`
 * or `wallet`); never placed into plaintext summaries or model context.
 */

export type VaultAgentAccess = "never" | "blind_broker_only";

export type VaultBoundAdapter = "browser_login" | "browser_checkout" | "none";

export type VaultItemCategory = "passkey" | "login" | "card" | "api_key" | "identity_or_note";

export type VaultItemGovernance = {
  /** Whether One may request an owner-approved Blind Broker adapter for this item. */
  agentAccess: VaultAgentAccess;
  /** Whether this item may participate in explicit, time-bounded, revocable PKM consent sharing. */
  shareable: boolean;
  /** Narrow adapter permitted when agentAccess === "blind_broker_only". */
  boundAdapter: VaultBoundAdapter;
};

export function defaultVaultGovernance(category: VaultItemCategory): VaultItemGovernance {
  switch (category) {
    case "login":
      return {
        agentAccess: "blind_broker_only",
        shareable: false,
        boundAdapter: "browser_login",
      };
    case "card":
      return {
        agentAccess: "blind_broker_only",
        shareable: false,
        boundAdapter: "browser_checkout",
      };
    case "api_key":
      return {
        agentAccess: "blind_broker_only",
        shareable: false,
        boundAdapter: "none",
      };
    case "identity_or_note":
    default:
      return {
        agentAccess: "never",
        shareable: false,
        boundAdapter: "none",
      };
  }
}

export function vaultCategoryForSecretKind(
  kind: string,
  isWebsiteLogin = false,
): VaultItemCategory {
  if (kind === "passkey") return "passkey";
  if (isWebsiteLogin) return "login";
  if (kind === "payment_card") return "card";
  if (kind === "credential" || kind === "api_key" || kind === "token" || kind === "private_key") {
    return "api_key";
  }
  return "identity_or_note";
}

export function normalizeVaultGovernance(
  raw: unknown,
  category: VaultItemCategory,
): VaultItemGovernance {
  const defaults = defaultVaultGovernance(category);
  if (category === "passkey" || !raw || typeof raw !== "object" || Array.isArray(raw)) {
    return defaults;
  }
  const rec = raw as Record<string, unknown>;
  const rawAccess = rec.agentAccess ?? rec.agent_access;
  const agentAccess: VaultAgentAccess =
    rawAccess === "never" || rawAccess === "blind_broker_only"
      ? rawAccess
      : defaults.agentAccess;
  const shareable = typeof rec.shareable === "boolean" ? rec.shareable : defaults.shareable;
  const rawAdapter = rec.boundAdapter ?? rec.bound_adapter;
  const boundAdapter: VaultBoundAdapter =
    rawAdapter === "browser_login" || rawAdapter === "browser_checkout" || rawAdapter === "none"
      ? rawAdapter
      : defaults.boundAdapter;
  return {
    agentAccess,
    shareable,
    boundAdapter: agentAccess === "never" ? "none" : boundAdapter,
  };
}

export function serializeVaultGovernance(
  governance: VaultItemGovernance,
): { agent_access: VaultAgentAccess; shareable: boolean; bound_adapter: VaultBoundAdapter } {
  return {
    agent_access: governance.agentAccess,
    shareable: Boolean(governance.shareable),
    bound_adapter: governance.agentAccess === "never" ? "none" : governance.boundAdapter,
  };
}
