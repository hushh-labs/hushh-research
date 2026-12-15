import { getAuthSessionGeneration, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";

let current: { owner: string; generation: number | null; enabled: boolean } | null = null;
let subscribed = false;
export function feedAttentionEnabled(owner: string): boolean {
  return current?.owner === owner && current.generation === getAuthSessionGeneration() && current.enabled;
}
export function setFeedAttentionMode(owner: string, enabled: boolean): boolean {
  if (!subscribed) {
    subscribed = true;
    subscribeAuthSessionGeneration(() => { current = null; });
  }
  const changed = feedAttentionEnabled(owner) !== enabled;
  current = { owner, generation: getAuthSessionGeneration(), enabled };
  return changed;
}
