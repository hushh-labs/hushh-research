"use client";

import { clearAgentPkmContext } from "@/lib/agent/agent-pkm-memory";
import { hasWikiCredential } from "@/lib/files/wiki/canonical-autowriter";
import { clearCoreAgentMarkdownCache } from "@/lib/pkm/agent-core-markdown-files";
import {
  appendMarkdownMemoryFacts,
  loadMarkdownMemory,
  peekMarkdownMemory,
} from "@/lib/pkm/markdown-memory";
import { sha256Hex } from "@/lib/vault/vault-blob-fulfillment";

const MAX_QUESTION_CHARS = 160;
const MAX_ANSWER_CHARS = 640;

function sanitizeMemoryLine(raw: string, maxChars: number): string {
  return String(raw || "")
    .replace(/<!--|-->/g, " ")
    .replace(/[\r\n\u2028\u2029]+/g, " ")
    .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|`{3,}|~{3,})/, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars)
    .trim();
}

/**
 * Formats an owner's manual reply to a Question / Information Request as one
 * concise, plain-text Personal Wiki memory bullet without structural markers.
 */
export function formatManualAnswerMemoryFact(
  question: string,
  answer: string,
): string {
  const cleanAnswer = sanitizeMemoryLine(answer, MAX_ANSWER_CHARS);
  if (!cleanAnswer) return "";
  const cleanQuestion = sanitizeMemoryLine(question, MAX_QUESTION_CHARS);
  if (!cleanQuestion) return cleanAnswer;
  const separator = /[?.!]$/.test(cleanQuestion) ? " " : ": ";
  return `${cleanQuestion}${separator}${cleanAnswer}`;
}

export type RememberManualAnswerResult =
  | {
      saved: true;
      previousMarkdown: string;
      markdown: string;
      factText: string;
    }
  | {
      saved: false;
      reason: "empty" | "secret_refused" | "unchanged" | "failed";
    };

/**
 * Persists an owner's manual reply strictly into their own encrypted
 * `one_memory` Personal Wiki document. Never grants consent to any other
 * requester and never writes to `# Feed` or any shareable domain.
 */
export async function rememberManualAnswerInPersonalWiki(params: {
  userId: string;
  vaultKey: string;
  vaultOwnerToken: string;
  requestId: string;
  question: string;
  answer: string;
}): Promise<RememberManualAnswerResult> {
  const trimmedAnswer = String(params.answer || "").trim();
  if (!trimmedAnswer) {
    return { saved: false, reason: "empty" };
  }
  if (hasWikiCredential(trimmedAnswer) || hasWikiCredential(params.question)) {
    return { saved: false, reason: "secret_refused" };
  }
  const factText = formatManualAnswerMemoryFact(params.question, trimmedAnswer);
  if (!factText) {
    return { saved: false, reason: "empty" };
  }

  try {
    const existing =
      (await loadMarkdownMemory({
        userId: params.userId,
        vaultKey: params.vaultKey,
        vaultOwnerToken: params.vaultOwnerToken,
      }).catch(() => null)) ?? peekMarkdownMemory(params.userId);
    const previousMarkdown = existing?.markdown ?? "";
    const digest = await sha256Hex(
      new TextEncoder().encode(`${params.requestId}:${factText}`),
    );
    const result = await appendMarkdownMemoryFacts({
      userId: params.userId,
      vaultKey: params.vaultKey,
      vaultOwnerToken: params.vaultOwnerToken,
      facts: [{ section: "Facts", text: factText }],
      confirmation: {
        confirmedByUser: true,
        surface: "web",
        source: "pkm_memory_edited_button",
      },
      idempotencyScope: `manual_answer_reply:${params.requestId}:${digest.slice(0, 12)}`,
    });

    if (!result.success || !result.markdown) {
      return { saved: false, reason: "failed" };
    }
    if (result.saved <= 0 || result.markdown === previousMarkdown) {
      return { saved: false, reason: "unchanged" };
    }

    clearCoreAgentMarkdownCache(params.userId);
    clearAgentPkmContext(params.userId, { preserveMarkdown: true });

    return {
      saved: true,
      previousMarkdown,
      markdown: result.markdown,
      factText,
    };
  } catch {
    return { saved: false, reason: "failed" };
  }
}
