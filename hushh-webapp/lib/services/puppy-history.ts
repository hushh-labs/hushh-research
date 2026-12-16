import type { AgentChatConversation } from "./agent-chat-client";
import type { PuppyChatTurn } from "@/lib/agent/use-puppy-turn";
import { snapshotValidatedAuthSessionOwner, isValidatedAuthSessionOwnerCurrent } from "@/lib/auth/session-owner";
import { isVaultSessionEpochCurrent } from "@/lib/vault/session-epoch";
import { chatKeyRefusalCode, oneChatKeyHeaders, routeChatKeyRefusal } from "@/lib/vault/one-chat-key";
import { ApiService } from "./api-service";

export type PuppyConversation = AgentChatConversation & { revision?: number; catalogVersion?: string | null };
export type PuppyPage = { conversation: PuppyConversation; turns: PuppyChatTurn[]; before: string | null };
export type PuppyOwner = { ownerId: string; vaultKey: string; epoch: number };

export async function puppyHistoryRequest<T>(owner: PuppyOwner, path: string, init: RequestInit = {}): Promise<T> {
  const identity = snapshotValidatedAuthSessionOwner();
  const current = () => !!identity && identity.userId === owner.ownerId &&
    isValidatedAuthSessionOwnerCurrent(identity) && isVaultSessionEpochCurrent(owner.epoch);
  if (!current()) throw new Error("POD_OWNER_CHANGED");
  const headers = await oneChatKeyHeaders(owner.vaultKey);
  if (!current()) throw new Error("POD_OWNER_CHANGED");
  const response = await ApiService.ownerPodRequest("puppy/conversations" + path, {
    ...init, cache: "no-store", headers: { ...headers, "Content-Type": "application/json" },
  }, false, undefined, undefined, current);
  const body = response.status === 204 ? undefined : await response.json();
  if (!current()) throw new Error("POD_OWNER_CHANGED");
  if (!response.ok) {
    const refusal = chatKeyRefusalCode(body);
    if (refusal) throw routeChatKeyRefusal(refusal, owner.epoch);
    throw new Error(response.status === 404 ? "PUPPY_THREAD_MISSING" : "PUPPY_HISTORY_UNAVAILABLE");
  }
  return body as T;
}
