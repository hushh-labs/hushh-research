/**
 * Canonical modular Connector Adapter Registry for One Chat.
 *
 * Mail, Calendar, Drive, Plaid, Stripe, Location, and custom MCP servers are
 * uniform pluggable connectors behind one lifecycle contract rather than
 * per-connector special cases:
 * - Uniform display labels and fallback Profile connector destinations.
 * - Uniform inline-connect capability declaration (`supportsInlineDirectiveConnect`).
 * - Uniform typed silent continuation envelope (`{ provider, hidden: true, prompt }`)
 *   transmitted in `forwardedProps.connectorContinuation` and persisted server-side
 *   by turn metadata (`hussh:hidden_turn:<invocation_id>`), eliminating fragile
 *   English string-matching heuristics.
 */

export type ConnectorContinuationProvider =
  | "gmail"
  | "calendar"
  | "drive"
  | "contacts"
  | "plaid"
  | "stripe"
  | "location"
  | "custom"
  | "browser";

export type ConnectorContinuationWirePayload = {
  provider: ConnectorContinuationProvider;
  hidden: true;
};

export type ConnectorContinuationSpec = ConnectorContinuationWirePayload & {
  prompt: string;
};

export type ConnectorContinuationBuildDetail = {
  institutionName?: string | null;
  action?: "connected" | "refreshed";
};

export type ConnectorAdapter = {
  readonly provider: ConnectorContinuationProvider;
  readonly label: string;
  readonly profileConnectorId: "gmail" | "calendar" | "google_drive" | null;
  readonly supportsInlineDirectiveConnect: boolean;
  readonly buildContinuation: (
    detail?: ConnectorContinuationBuildDetail,
  ) => ConnectorContinuationSpec;
};

const CONNECTOR_ADAPTERS: Readonly<Record<ConnectorContinuationProvider, ConnectorAdapter>> = {
  gmail: {
    provider: "gmail",
    label: "Gmail",
    profileConnectorId: "gmail",
    supportsInlineDirectiveConnect: true,
    buildContinuation: () => ({
      provider: "gmail",
      hidden: true,
      prompt:
        "Gmail access is now connected. Continue my pending Mail request in this conversation using the connected mailbox. If a write or send is needed, stage the draft or review card for my confirmation; do not send yet.",
    }),
  },
  calendar: {
    provider: "calendar",
    label: "Calendar",
    profileConnectorId: "calendar",
    supportsInlineDirectiveConnect: true,
    buildContinuation: () => ({
      provider: "calendar",
      hidden: true,
      prompt:
        "Continue my pending Calendar request in this conversation. Check the connected account and permissions required for that request. If access is missing, show the inline authorization action. If the request changes Calendar, show its proposal for my review; do not execute it yet.",
    }),
  },
  drive: {
    provider: "drive",
    label: "Drive",
    profileConnectorId: "google_drive",
    supportsInlineDirectiveConnect: true,
    buildContinuation: () => ({
      provider: "drive",
      hidden: true,
      prompt:
        "Google Drive access is now updated. Continue my pending Drive request in this conversation using the connected account.",
    }),
  },
  contacts: {
    provider: "contacts",
    label: "Contacts",
    profileConnectorId: null,
    supportsInlineDirectiveConnect: true,
    buildContinuation: () => ({
      provider: "contacts",
      hidden: true,
      prompt:
        "Google Contacts access is now connected. Continue my pending Contacts or scheduling request in this conversation.",
    }),
  },
  plaid: {
    provider: "plaid",
    label: "Plaid",
    profileConnectorId: null,
    supportsInlineDirectiveConnect: false,
    buildContinuation: (detail) => {
      if (detail?.action === "refreshed") {
        return {
          provider: "plaid",
          hidden: true,
          prompt:
            "I just refreshed my Plaid bank accounts. Summarize my updated balances and confirm my shared scopes updated.",
        };
      }
      const institution = detail?.institutionName?.trim();
      return {
        provider: "plaid",
        hidden: true,
        prompt: institution
          ? `I just connected ${institution} with Plaid. Summarize my connected accounts, balances, and updated financial scopes.`
          : "I just connected my bank account with Plaid. Summarize my connected accounts, balances, and updated financial scopes.",
      };
    },
  },
  stripe: {
    provider: "stripe",
    label: "Stripe",
    profileConnectorId: null,
    supportsInlineDirectiveConnect: false,
    buildContinuation: () => ({
      provider: "stripe",
      hidden: true,
      prompt:
        "Stripe payout setup was updated. Check my current Stripe payout readiness and summarize next steps.",
    }),
  },
  location: {
    provider: "location",
    label: "Location",
    profileConnectorId: null,
    supportsInlineDirectiveConnect: false,
    buildContinuation: () => ({
      provider: "location",
      hidden: true,
      prompt:
        "Location access is now allowed. Answer my previous question using my current location.",
    }),
  },
  browser: {
    provider: "browser",
    label: "Browser",
    profileConnectorId: null,
    supportsInlineDirectiveConnect: false,
    buildContinuation: () => ({
      provider: "browser",
      hidden: true,
      prompt:
        "My browser task in this conversation has finished. Tell me what it found, with the source links.",
    }),
  },
  custom: {
    provider: "custom",
    label: "Connectors",
    profileConnectorId: null,
    supportsInlineDirectiveConnect: false,
    buildContinuation: () => ({
      provider: "custom",
      hidden: true,
      prompt:
        "Connector setup was updated. Continue my pending request in this conversation.",
    }),
  },
};

export function getConnectorAdapter(
  provider: ConnectorContinuationProvider,
): ConnectorAdapter {
  return CONNECTOR_ADAPTERS[provider];
}

export function isConnectorContinuationProvider(
  value: string,
): value is ConnectorContinuationProvider {
  return Object.prototype.hasOwnProperty.call(CONNECTOR_ADAPTERS, value);
}

export function listConnectorAdapters(): readonly ConnectorAdapter[] {
  return Object.values(CONNECTOR_ADAPTERS);
}

/**
 * Pure typed predicate for hidden connector continuation user turns.
 * Uses only structured turn metadata (zero English text matching).
 */
export function isHiddenContinuationMessage(message: {
  role?: string;
  hiddenContinuation?: boolean;
  metadata?: { hiddenContinuation?: boolean } | null;
}): boolean {
  return (
    message.role === "user" &&
    (message.hiddenContinuation === true || message.metadata?.hiddenContinuation === true)
  );
}
