import { apiJson } from "@/lib/services/api-client";
import { observeSpecialistChatTurn } from "@/lib/observability/product-activity-client";
import { oneChatKeyHeaders } from "@/lib/vault/one-chat-key";
import { ownerUsesPrivateConnectorCustody } from "@/lib/one/connector-custody";
import {
  privateAgentSpecialistTurn,
} from "@/lib/services/private-agent-specialist-chat";

/** One conversational turn with the Gmail inbox agent. */
export interface EmailChatResponse {
  conversationId: string;
  response: string;
  isComplete: boolean;
  stateChanged: boolean;
}

function jsonAuthHeaders(vaultOwnerToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${vaultOwnerToken}`,
    "Content-Type": "application/json",
  };
}

/**
 * Client for the Gmail inbox agent chat. Mirrors OneMarketplaceService.chat: a
 * read-only conversational turn over the connected mailbox (needs-reply + inbox
 * search). VAULT_OWNER token authorizes the turn; the backend reuses the existing
 * gmail.readonly connection. A person whose agent runs privately asks their own
 * agent instead; the question never reaches the hub.
 */
export class EmailChatService {
  static async chat(params: {
    vaultOwnerToken: string;
    /** Unlocked vault key; only its derived chat key is sent (history is sealed with it). */
    vaultKey: string | null | undefined;
    message: string;
    conversationId?: string | null;
  }): Promise<EmailChatResponse> {
    if (await ownerUsesPrivateConnectorCustody()) {
      return privateAgentSpecialistTurn({ focus: "email", ...params });
    }
    const chatKeyHeaders = await oneChatKeyHeaders(params.vaultKey);
    return observeSpecialistChatTurn("chat:agent_email", async () =>
      apiJson<EmailChatResponse>("/api/one/email/chat", {
        method: "POST",
        headers: {
          ...jsonAuthHeaders(params.vaultOwnerToken),
          ...chatKeyHeaders,
        },
        body: JSON.stringify({
          message: params.message,
          conversationId: params.conversationId ?? null,
        }),
      }),
    );
  }
}
