// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

/**
 * Memory-only handoff for launching a One chat prompt (for example, Browser Use
 * or a monthly reminder from Consent Center) without writing plaintext to
 * localStorage or embedding prompt text in URL query strings.
 */

export interface PendingChatLaunch {
  prompt: string;
  requestId?: string | null;
  openBrowser?: boolean;
  queuedAt: number;
}

const TTL_MS = 2 * 60 * 1000;
let pendingLaunch: PendingChatLaunch | null = null;
const listeners = new Set<() => void>();

export function queuePendingChatLaunch(input: {
  prompt: string;
  requestId?: string | null;
  openBrowser?: boolean;
}): void {
  const cleanPrompt = String(input.prompt || "").trim();
  if (!cleanPrompt) return;
  pendingLaunch = {
    prompt: cleanPrompt,
    requestId: input.requestId ? String(input.requestId).trim() : null,
    openBrowser: Boolean(input.openBrowser),
    queuedAt: Date.now(),
  };
  for (const listener of listeners) {
    listener();
  }
}

export function peekPendingChatLaunch(): PendingChatLaunch | null {
  if (!pendingLaunch) return null;
  if (Date.now() - pendingLaunch.queuedAt > TTL_MS) {
    pendingLaunch = null;
    return null;
  }
  return pendingLaunch;
}

export function consumePendingChatLaunch(): PendingChatLaunch | null {
  const current = peekPendingChatLaunch();
  pendingLaunch = null;
  return current;
}

export function subscribePendingChatLaunch(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
