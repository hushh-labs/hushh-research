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
  | "browser"
  | "connections";

export type ConnectorContinuationWirePayload = {
  provider: ConnectorContinuationProvider;
  hidden: true;
  /** Sealed people the owner said No thanks to on a connection card. */
  declined?: string[];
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
        "Gmail access is now connected. If I had a pending Mail request in this conversation, continue it now using the connected mailbox. If a write or send is needed, stage the draft or review card for my confirmation; do not send yet. If I was only checking Gmail status or setting it up with no pending task, briefly confirm Gmail is connected without saying there is no pending request and without emitting another connection status card.",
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
        "Google Calendar access was just updated. If I had a pending Calendar request in this conversation, continue it now using the connected account and permissions. If required permissions are still missing, show the inline authorization action. If the request changes Calendar, show its proposal for my review; do not execute it yet. If I was only checking Calendar status or setting it up with no pending task, briefly confirm Google Calendar is connected and offer what I can do next without saying there is no pending request and without emitting another connection status card.",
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
        "Google Drive access is now updated. If I had a pending Drive request in this conversation, continue it now using the connected account. If I was only checking Drive status or setting it up with no pending task, briefly confirm Google Drive is connected without saying there is no pending request and without emitting another connection status card.",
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
        "Google Contacts access is now connected. If I had a pending Contacts or scheduling request in this conversation, continue it now. If I was only checking Contacts status or setting it up with no pending task, briefly confirm Google Contacts is connected without saying there is no pending request and without emitting another connection status card.",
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
  connections: {
    provider: "connections",
    label: "Connections",
    profileConnectorId: null,
    supportsInlineDirectiveConnect: false,
    // Asks for nothing and agrees to nothing: the server reads the person's new state itself.
    buildContinuation: () => ({
      provider: "connections",
      hidden: true,
      prompt: "What do you still need from me?",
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
        "Connector setup was updated. If I had a pending request in this conversation, continue it now. If I was only checking or setting up connectors with no pending task, briefly confirm the update without saying there is no pending request.",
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
