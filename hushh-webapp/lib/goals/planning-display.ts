// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

import { snapshotValidatedAuthSessionOwner, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import type { Goal } from "@/lib/goals/goal-model";
import { CacheService } from "@/lib/services/cache-service";
import { googleConnectionEpoch } from "@/lib/cache/google-connection-epoch";
import type { TodoItem } from "@/lib/services/todo-list-pkm-service";
import { snapshotVaultUnlockGeneration, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

type Display = { goals: Goal[]; tasks: TodoItem[] };
type Screen = "goals" | "tasks";
const prefixes = { goals: "goals_view_", tasks: "todos_view_" } as const;
/** Open tasks as last shown, Mail and Calendar ones included. They stay in memory and are never sealed. */
const ROWS = "open_task_rows_";
type Rows = { epoch: number; rows: TodoItem[] };

// The two screens share an encrypted domain but can finish reading independently.
// Keep only the last verified display for each. A copy never grants write authority.
let unlock = snapshotVaultUnlockGeneration();
function clear() {
  for (const prefix of [...Object.values(prefixes), ROWS]) CacheService.getInstance().invalidatePattern(prefix);
}
subscribeAuthSessionGeneration(clear);
subscribeVaultSessionEpoch(() => {
  const now = snapshotVaultUnlockGeneration();
  if (now !== unlock) clear();
  unlock = now;
});

export function planningDisplay(owner: string, screen: Screen) {
  const auth = snapshotValidatedAuthSessionOwner();
  const generation = snapshotVaultUnlockGeneration();
  const current = () => auth?.userId === owner &&
    auth.generation === snapshotValidatedAuthSessionOwner()?.generation &&
    generation === snapshotVaultUnlockGeneration();
  const resource = prefixes[screen] + owner;
  return {
    peek: () => current() ? CacheService.getInstance().peek<Display>(resource)?.data ?? null : null,
    publish(data: Display) {
      if (current()) CacheService.getInstance().set(resource, data);
    },
    forget() {
      if (current()) CacheService.getInstance().invalidateMany([resource, ROWS + owner]);
    },
  };
}

/** After an app restart the sealed copy can arrive just after the screen mounts. Paint it then, unless the live answer won. */
export function onSavedCopy(display: ReturnType<typeof planningDisplay>, paint: (saved: Display) => void): () => void {
  return CacheService.getInstance().subscribe(() => {
    const saved = display.peek();
    if (saved) paint(saved);
  });
}

export function accessEnded(error: unknown) {
  return error != null && typeof error === "object" && "status" in error &&
    (error.status === 401 || error.status === 403 || error.status === 410);
}

/** The open tasks this owner last saw, or null. Ends with a lock, a sign out or a Google account change. */
export function openTaskRows(owner: string) {
  const auth = snapshotValidatedAuthSessionOwner();
  const generation = snapshotVaultUnlockGeneration();
  const epoch = googleConnectionEpoch(owner);
  const current = () => Boolean(auth) && auth?.userId === owner &&
    auth.generation === snapshotValidatedAuthSessionOwner()?.generation &&
    generation === snapshotVaultUnlockGeneration() && epoch === googleConnectionEpoch(owner);
  const cache = CacheService.getInstance();
  return {
    peek: () => {
      const saved = current() ? cache.peek<Rows>(ROWS + owner)?.data : null;
      return saved?.epoch === epoch ? saved.rows : null;
    },
    publish(rows: TodoItem[]) {
      if (current()) cache.set<Rows>(ROWS + owner, { epoch, rows });
    },
  };
}
