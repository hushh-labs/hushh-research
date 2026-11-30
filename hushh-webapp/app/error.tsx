// SPDX-License-Identifier: Apache-2.0
"use client";

import { useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { clearAgentChatHistoryCache } from "@/lib/agent/agent-chat-history-cache";
import { clearInAppChatSelection } from "@/lib/agent/in-app-chat-selection";
import {
  isChunkLoadError,
  safeErrorClass,
  safeErrorDigest,
  tryOneShotChunkReload,
} from "@/lib/errors/chunk-load-recovery";
import { reloadWindow } from "@/lib/utils/browser-navigation";

type RouteErrorProps = {
  error: Error & { digest?: string };
  reset: () => void;
};

function clearCachedChatViewState(): void {
  try {
    clearAgentChatHistoryCache(undefined, { includeDevice: true });
  } catch {
    // Never fail recovery if device cache storage is unavailable.
  }
  try {
    clearInAppChatSelection();
  } catch {
    // Selection state is in-memory only.
  }
  if (typeof window === "undefined") return;
  try {
    const keysToRemove: string[] = [];
    for (let index = 0; index < window.sessionStorage.length; index += 1) {
      const key = window.sessionStorage.key(index);
      if (
        key &&
        (key.startsWith("hussh:in-app-chat:") ||
          key.startsWith("hushh:in-app-chat:"))
      ) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      window.sessionStorage.removeItem(key);
    }
  } catch {
    // Ignore storage access errors in restricted browsing contexts.
  }
}

export default function RouteError({ error, reset }: RouteErrorProps) {
  const retriedOnceRef = useRef(false);
  const errorClass = safeErrorClass(error);
  const digest = safeErrorDigest(error);
  const isChunkError = isChunkLoadError(error);

  useEffect(() => {
    console.error("[RouteErrorBoundary]", {
      errorClass,
      digest,
      isChunkError,
    });
    if (isChunkError) {
      tryOneShotChunkReload("route-error");
    }
  }, [digest, errorClass, isChunkError]);

  const handleRetry = () => {
    if (isChunkError) {
      reloadWindow();
      return;
    }
    clearCachedChatViewState();
    if (retriedOnceRef.current) {
      reloadWindow();
      return;
    }
    retriedOnceRef.current = true;
    reset();
  };

  const handleReloadFresh = () => {
    clearCachedChatViewState();
    reloadWindow();
  };

  return (
    <main
      data-route-error={errorClass}
      className="flex min-h-dvh items-center justify-center bg-background px-6 text-foreground"
    >
      <div className="w-full max-w-sm text-center">
        <h1 className="text-2xl font-semibold">This view couldn&apos;t load</h1>
        <p className="mt-3 text-sm text-muted-foreground">
          Retry to continue where you left off, or reload fresh if an update just landed.
        </p>
        <div className="mt-5 flex justify-center gap-3">
          <Button type="button" size="standard" onClick={handleRetry}>
            Retry
          </Button>
          <Button
            type="button"
            variant="outline"
            size="standard"
            onClick={handleReloadFresh}
          >
            Reload fresh
          </Button>
        </div>
      </div>
    </main>
  );
}
