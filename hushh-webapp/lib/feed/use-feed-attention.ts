"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { FeedAttentionService, type AttentionCapabilities } from "@/lib/services/feed-attention-service";
import { knownFeedAttentionMode, setFeedAttentionMode } from "./attention-mode";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { dispatchFeedStateChanged } from "./feed-events";

export function useFeedAttention(owner: string | null, active: boolean,
  getToken: () => Promise<string>, isCurrent: () => boolean) {
  const [mode, setMode] = useState<"checking" | "legacy" | "attention">(() => {
    if (!owner) return "checking";
    const known = knownFeedAttentionMode(owner);
    if (known === true) return "attention";
    if (known === false) return "legacy";
    return "checking";
  });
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
    let admitted = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const current = () => !retired && isCurrent();
    const scheduleNext = () => {
      clearTimeout(timer);
      if (retired || !admitted) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      timer = setTimeout(() => void refresh(), 2000);
    };
    const refresh = async () => {
      clearTimeout(timer);
      try {
        const value = await FeedAttentionService.capabilities({ idToken: await getToken(), isCurrent: current, signal: controller.signal });
        if (!current()) return;
        setCapabilities(previous => previous?.enabled === value.enabled && previous.revision === value.revision
          && previous.policy_revision === value.policy_revision ? previous : value);
        select(value.enabled === true);
        // Runtime switch changes require no reload. Non-UAT clients do not poll.
        admitted = value.admitted === true;
        scheduleNext();
      } catch {
        if (current()) select(false);
      }
    };
    const onVisibilityChange = () => {
      if (retired || !admitted) return;
      if (document.visibilityState === "hidden") clearTimeout(timer);
      else void refresh();
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    void refresh();
    return () => {
      retired = true;
      controller.abort();
      clearTimeout(timer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, [owner, active, getToken, isCurrent, select]);
  const disable = useCallback(() => select(false), [select]);
  return { mode, modeRef, capabilities, disable };
}
