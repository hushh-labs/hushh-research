import { getAuthSessionGeneration, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";

let current: { owner: string; generation: number | null; enabled: boolean } | null = null;
let subscribed = false;
export function knownFeedAttentionMode(owner: string): boolean | null {
  if (current?.owner === owner && current.generation === getAuthSessionGeneration()) {
    return current.enabled;
  }
  return null;
}
export function feedAttentionEnabled(owner: string): boolean {
  return knownFeedAttentionMode(owner) === true;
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
