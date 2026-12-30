/** Stateless preparation on the owner's admitted runtime. Storage stays in the app. */
import { ApiService } from "@/lib/services/api-service";
import { ownerContentIsPrivate } from "@/lib/services/private-agent-specialist-chat";
import { assertNoUnguardedSecrets } from "@/lib/pkm/secret-span-guard";
import type { MemoryV2OwnerRequest, MemoryV2UpdateMode } from "@/lib/pkm/memory-v2";
import type { ChatMemoryMessage, ChatMemoryRewrite, ChatMemorySession } from "./chat-memory-runtime";

function readOwnerRequests(value: unknown): MemoryV2OwnerRequest[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is MemoryV2OwnerRequest => Boolean(entry) && typeof entry === "object" &&
    typeof entry.page === "string" && typeof entry.quote === "string" &&
    (entry.action === "correct" || entry.action === "remove"));
}

export async function rewriteChatMemory(
  session: ChatMemorySession,
  input: {
    currentMarkdown: string; messages: ChatMemoryMessage[]; maxTokens: number; signal?: AbortSignal;
    /** v2: the paged one.memory.md.v2 document (Confidential Sandbox owners). */
    format?: "v1" | "v2";
    mode?: MemoryV2UpdateMode;
  },
): Promise<ChatMemoryRewrite> {
  if (session.isCurrent && !session.isCurrent()) throw new Error("MEMORY_OWNER_CHANGED");
  assertNoUnguardedSecrets([input.currentMarkdown, ...input.messages.map(message => message.content)], { allowIdentifierProcessing: true });
  const privateOwner = await ownerContentIsPrivate();
  const init = {
    method: "POST",
    signal: input.signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      user_id: session.userId,
      current_markdown: input.currentMarkdown,
      messages: input.messages.map(({ id, conversationId, role, content }) => ({ id, conversationId, role, content })),
      max_tokens: input.maxTokens,
      ...(input.format === "v2" ? { format: "v2", mode: input.mode ?? "chat" } : {}),
    }),
  };
  const response = privateOwner
    ? await ApiService.ownerPodRequest("memory/rewrite", init, false, undefined, undefined, session.isCurrent)
    : await ApiService.apiFetch("/api/pkm/memory/rewrite", {
        ...init,
        headers: { ...init.headers, Authorization: `Bearer ${session.vaultOwnerToken}` },
        isEffectCurrent: session.isCurrent,
      });
  if (!response.ok) {
    const detail = (await response.json().catch(() => null))?.detail;
    // An older Pod rejects the v2 envelope before model execution. Never retry
    // a paged document as v1 or include the server's echoed input in errors.
    if (privateOwner && input.format === "v2" && response.status === 422 &&
      Array.isArray(detail) && detail.length > 0 && detail.every(issue =>
        issue?.type === "extra_forbidden" && Array.isArray(issue.loc) &&
        issue.loc.length === 2 && issue.loc[0] === "body" &&
        (issue.loc[1] === "format" || issue.loc[1] === "mode")
      )) {
      throw new Error("POD_MEMORY_FORMAT_UNSUPPORTED");
    }
    const code: unknown = detail?.code;
    if (typeof code === "string") throw new Error(code);
    // The private agent gives a code for its own failures. A bare 502 to 504 came from in front of it.
    throw new Error(privateOwner && response.status >= 502 && response.status <= 504 ? "POD_NOT_REACHED" : `MEMORY_REWRITE_FAILED_${response.status}`);
  }
  if (session.isCurrent && !session.isCurrent()) throw new Error("MEMORY_OWNER_CHANGED");
  const result: unknown = await response.json();
  if (!result || typeof result !== "object" || !("markdown" in result) || typeof result.markdown !== "string") {
    throw new Error("INVALID_MEMORY_DOCUMENT");
  }
  return { markdown: result.markdown,
    ...("owner_requests" in result ? { ownerRequests: readOwnerRequests(result.owner_requests) } : {}) };
}
