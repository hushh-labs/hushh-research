"use client";

import { useSyncExternalStore } from "react";
import { resolveAppEnvironment } from "@/lib/app-env";
import { MAX_GOAL_TASK_CANDIDATES } from "@/lib/services/todo-suggestion-service";
import {
  isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner,
  subscribeAuthSessionGeneration, type AuthSessionOwnerSnapshot,
} from "@/lib/auth/session-owner";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";

export const GOAL_MATCH_DESCRIPTION = `Your private agent compares this goal with up to ${MAX_GOAL_TASK_CANDIDATES} saved task titles to suggest links.`;

export type GoalTaskReview = Readonly<{ owner: AuthSessionOwnerSnapshot; epoch: number; allowModelProcessing: true }>;

export function beginGoalTaskReview(userId: string): GoalTaskReview | null {
  const owner = snapshotValidatedAuthSessionOwner();
  if (resolveAppEnvironment() !== "development" || owner?.userId !== userId) return null;
  return { owner, epoch: snapshotVaultSessionEpoch(), allowModelProcessing: true };
}

export function isGoalTaskReviewCurrent(review: GoalTaskReview | null, userId: string): boolean {
  return !!review && review.owner.userId === userId && isValidatedAuthSessionOwnerCurrent(review.owner) &&
    isVaultSessionEpochCurrent(review.epoch);
}

function subscribe(listener: () => void) {
  const unsubscribeOwner = subscribeAuthSessionGeneration(listener);
  const unsubscribeVault = subscribeVaultSessionEpoch(listener);
  return () => { unsubscribeOwner(); unsubscribeVault(); };
}

export function useCurrentGoalTaskReview(review: GoalTaskReview | null, userId: string) {
  const current = useSyncExternalStore(subscribe, () => isGoalTaskReviewCurrent(review, userId), () => false);
  return current ? review : null;
}
