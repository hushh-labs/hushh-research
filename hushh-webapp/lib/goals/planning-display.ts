// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

import { snapshotValidatedAuthSessionOwner, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import type { Goal } from "@/lib/goals/goal-model";
import { CacheService } from "@/lib/services/cache-service";
import type { TodoItem } from "@/lib/services/todo-list-pkm-service";
import { snapshotVaultUnlockGeneration, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

type Display = { goals: Goal[]; tasks: TodoItem[] };
type Screen = "goals" | "tasks";
const prefixes = { goals: "goals_view_", tasks: "todos_view_" } as const;

// The two screens share an encrypted domain but can finish reading independently.
// Keep only the last verified display for each. A copy never grants write authority.
let unlock = snapshotVaultUnlockGeneration();
function clear() {
  for (const prefix of Object.values(prefixes)) CacheService.getInstance().invalidatePattern(prefix);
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
      if (current()) CacheService.getInstance().invalidate(resource);
    },
  };
}

export function accessEnded(error: unknown) {
  return error != null && typeof error === "object" && "status" in error &&
    (error.status === 401 || error.status === 403 || error.status === 410);
}
