/** Fresh owner-keyed native reviews; no references enter the history cache. */
import { parseMcpCallReview } from "./mcp-call-review";
import { streamAgentChat, type AgentChatStreamHandlers } from "@/lib/services/agent-chat-client";
import { ApiService } from "@/lib/services/api-service";
import { oneChatKeyHeaders } from "@/lib/vault/one-chat-key";
import { snapshotValidatedAuthSessionOwner, isValidatedAuthSessionOwnerCurrent } from "@/lib/auth/session-owner";
import { snapshotVaultSessionEpoch, isVaultSessionEpochCurrent } from "@/lib/vault/session-epoch";
import { activeChatReviews, type ActiveChatReviews } from "./active-chat-reviews";
import { observeServerDate, serverNow } from "./server-clock";

type ChatInput = Parameters<typeof streamAgentChat>[0];
type Review = Parameters<NonNullable<AgentChatStreamHandlers["onMcpReview"]>>[0];

export async function recoverMcpReviews(input: Pick<ChatInput,
  "userId" | "vaultOwnerToken" | "vaultKey" | "loadConnectorConfigurations"
> & { conversationId: string; transport?: "native-adk-v1";
  isCurrent: () => boolean; handlers: AgentChatStreamHandlers;
  onActiveReviews?: (reviews: ActiveChatReviews, current: () => boolean) => void;
  /** Optional internal continuation hook so an in-page interrupt shares its original attempt. */
  resumeTurn?: (resumeInput: ChatInput) => Promise<unknown> }): Promise<Review[]> {
  const { resumeTurn, onActiveReviews, ...chatInput } = input;
  const owner = snapshotValidatedAuthSessionOwner();
  const epoch = snapshotVaultSessionEpoch();
  const current = () => Boolean(owner?.userId === input.userId &&
    isValidatedAuthSessionOwnerCurrent(owner) && isVaultSessionEpochCurrent(epoch) && input.isCurrent());
  if (!current()) return [];
  const response = await ApiService.getAgentChatHistory({ ...chatInput, limit: 1, ...(onActiveReviews ? { restoreReviews: true } : {}) });
  if (!response.ok) throw new Error("Reconnect to restore the connector review.");
  if (onActiveReviews && current()) observeServerDate(response.headers?.get("date"));
  const payload = await response.json() as { mcpReviews?: unknown };
  if (current()) onActiveReviews?.(activeChatReviews(payload, input.conversationId), current);
  if (!current() || !Array.isArray(payload.mcpReviews) || payload.mcpReviews.length > 32) return [];
  const chatKey = Object.values(await oneChatKeyHeaders(input.vaultKey))[0] ?? "";
  if (!current()) return [];
  return payload.mcpReviews.flatMap((item): Review[] => {
    if (!item || typeof item !== "object" || typeof item.interruptId !== "string" ||
        !item.interruptId || item.interruptId.length > 256) return [];
    const reference = parseMcpCallReview({
      originalFunctionCall: { name: item.reference?.toolName, args: {} },
      toolConfirmation: { confirmed: false, payload: item.reference },
    });
    if (!reference || Date.parse(reference.expiresAt) <= serverNow()) return [];
    const transport = item.transport === "native-adk-v1" || input.transport === "native-adk-v1"
      ? "native-adk-v1" : undefined;
    let attempted = false;
    return [{ reference, chatKey, conversationId: input.conversationId, isCurrent: current,
      loadConfiguration: input.loadConnectorConfigurations ? async () => {
        const configurations = await input.loadConnectorConfigurations!();
        if (!current()) throw new Error("The connector session changed.");
        const configuration = configurations.find(value => value.connectorId === reference.connectorId);
        if (reference.connectorId.startsWith("custom_") && !configuration) throw new Error("This connector was removed.");
        return configuration;
      } : undefined,
      resume: async (approval, signal, handlers) => {
        if (attempted || !current() || signal?.aborted) throw new Error("This review is no longer active.");
        attempted = true;
        await (resumeTurn ?? streamAgentChat)({ ...chatInput, message: "", signal, handlers: handlers ?? input.handlers,
          resumeMcpReview: { interruptId: item.interruptId, reference, approval, ...(transport ? { transport } : {}) },
        });
        if (!current()) throw new Error("The connector session changed.");
      },
    }];
  });
}
