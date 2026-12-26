import { useMemo, useSyncExternalStore } from "react";

import { peekPrivateGoogleConnectorStatuses } from "@/lib/cache/connector-status-cache";
import { CacheService } from "@/lib/services/cache-service";
import { starterPrompts } from "./agent-welcome-prompts";

const cold = () => JSON.stringify(starterPrompts(null));
const subscribe = (notify: () => void) => CacheService.getInstance().subscribe?.(notify) ?? (() => {});

/** Subscribe to the existing cache only. Unrelated writes leave the snapshot stable. */
export function useWelcomeStarters(owner: string | null | undefined, epoch: number): readonly string[] {
  const key = useSyncExternalStore(subscribe, () => {
    const row = owner ? peekPrivateGoogleConnectorStatuses(owner, epoch) : null;
    return JSON.stringify(starterPrompts(row && !row.isStale ? row.data : null));
  }, cold);
  return useMemo(() => JSON.parse(key) as string[], [key]);
}
