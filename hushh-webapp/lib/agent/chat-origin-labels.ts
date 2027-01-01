// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

export type ChatOrigin = "cloud" | "puppy" | "local";

export type ChatOriginMeta = {
  origin: ChatOrigin;
  /** Where the chat ran. */
  executionLabel: "Cloud" | "Paired computer" | "This computer";
  /** Where the chat history is saved. */
  storageLabel: "Saved in cloud" | "Saved on this computer";
  /** True when the chat stays only on the owning desktop computer. */
  localOnly: boolean;
};

const ORIGIN_META: Record<ChatOrigin, ChatOriginMeta> = {
  cloud: {
    origin: "cloud",
    executionLabel: "Cloud",
    storageLabel: "Saved in cloud",
    localOnly: false,
  },
  puppy: {
    origin: "puppy",
    executionLabel: "Paired computer",
    storageLabel: "Saved in cloud",
    localOnly: false,
  },
  local: {
    origin: "local",
    executionLabel: "This computer",
    storageLabel: "Saved on this computer",
    localOnly: true,
  },
};

export function isChatOrigin(value: unknown): value is ChatOrigin {
  return value === "cloud" || value === "puppy" || value === "local";
}

export function resolveChatOrigin(
  conversation: { chat_origin?: ChatOrigin | null },
  fallbackSurface: "one" | "puppy" = "one",
): ChatOrigin {
  if (isChatOrigin(conversation.chat_origin)) {
    return conversation.chat_origin;
  }
  return fallbackSurface === "puppy" ? "puppy" : "cloud";
}

export function getChatOriginMeta(origin: ChatOrigin): ChatOriginMeta {
  return ORIGIN_META[origin];
}

export function tagConversationsWithOrigin<
  T extends { id: string; chat_origin?: ChatOrigin | null },
>(rows: readonly T[], origin: ChatOrigin): Array<T & { chat_origin: ChatOrigin }> {
  return rows.map((row) => ({ ...row, chat_origin: origin }));
}

export function filterVisibleUnifiedConversations<
  T extends { chat_origin?: ChatOrigin | null },
>(
  rows: readonly T[],
  options: { isDesktop: boolean; fallbackSurface?: "one" | "puppy" },
): T[] {
  if (options.isDesktop) return [...rows];
  return rows.filter(
    (row) => resolveChatOrigin(row, options.fallbackSurface) !== "local",
  );
}
