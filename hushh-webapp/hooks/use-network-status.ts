"use client";

import { isNetworkConfirmedOffline, subscribeNetworkStatus } from "@/lib/runtime/network-status";
import { useSyncExternalStore } from "react";

/** Offline here means confirmed by a failed check, not only claimed by the platform. */
export function useNetworkStatus() {
  const offline = useSyncExternalStore(subscribeNetworkStatus, isNetworkConfirmedOffline, () => false);

  return {
    online: !offline,
    offline,
  };
}
