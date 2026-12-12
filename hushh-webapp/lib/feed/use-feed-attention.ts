"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { FeedAttentionService, type AttentionCapabilities } from "@/lib/services/feed-attention-service";
import { setFeedAttentionMode } from "./attention-mode";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { dispatchFeedStateChanged } from "./feed-events";

export function useFeedAttention(owner: string | null, active: boolean,
  getToken: () => Promise<string>, isCurrent: () => boolean) {
  const [mode, setMode] = useState<"checking" | "legacy" | "attention">("checking");
  const modeRef = useRef(mode);
  const [capabilities, setCapabilities] = useState<AttentionCapabilities | null>(null);
  const select = useCallback((enabled: boolean) => {
    if (!owner || !isCurrent()) return;
    modeRef.current = enabled ? "attention" : "legacy";
    setMode(modeRef.current);
    if (setFeedAttentionMode(owner, enabled)) {
      CacheSyncService.onFeedChanged(owner);
      dispatchFeedStateChanged("arrived");
    }
  }, [owner, isCurrent]);
  useEffect(() => {
    if (!owner || !active) return;
    let retired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const current = () => !retired && isCurrent();
    const refresh = async () => {
      try {
        const value = await FeedAttentionService.capabilities({ idToken: await getToken(), isCurrent: current, signal: controller.signal });
        if (!current()) return;
        setCapabilities(previous => previous?.enabled === value.enabled && previous.revision === value.revision
          && previous.policy_revision === value.policy_revision ? previous : value);
        select(value.enabled === true);
        // Runtime switch changes require no reload. Non-UAT clients do not poll.
        if (value.admitted) timer = setTimeout(() => void refresh(), 2000);
      } catch {
        if (current()) select(false);
      }
    };
    void refresh();
    return () => { retired = true; controller.abort(); clearTimeout(timer); };
  }, [owner, active, getToken, isCurrent, select]);
  const disable = useCallback(() => select(false), [select]);
  return { mode, modeRef, capabilities, disable };
}
