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
  safeReactErrorCode,
  tryOneShotChunkReload,
} from "@/lib/errors/chunk-load-recovery";
import { deleteEncryptedOwnerUiRecords } from "@/lib/storage/encrypted-owner-ui-cache";
import { reloadWindow } from "@/lib/utils/browser-navigation";

type RouteErrorProps = {
  error: Error & { digest?: string };
  reset: () => void;
};

const CACHE_CLEANUP_TIMEOUT_MS = 400;

async function clearCachedChatViewState(): Promise<void> {
  try {
    clearInAppChatSelection();
  } catch {
    // Selection state is in-memory only.
  }
  if (typeof window !== "undefined") {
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
  try {
    clearAgentChatHistoryCache(undefined, { includeDevice: false });
  } catch {
    // Ignore synchronous in-memory cache reset errors.
  }
  try {
    await Promise.race([
      deleteEncryptedOwnerUiRecords(undefined, "chat-history:"),
      new Promise<void>((resolve) => {
        setTimeout(resolve, CACHE_CLEANUP_TIMEOUT_MS);
      }),
    ]);
  } catch {
    // Never fail recovery if device cache storage is unavailable.
  }
}

export default function RouteError({ error, reset }: RouteErrorProps) {
  const retriedOnceRef = useRef(false);
  const errorClass = safeErrorClass(error);
  const reactCode = safeReactErrorCode(error);
  const digest = safeErrorDigest(error);
  const isChunkError = isChunkLoadError(error);

  useEffect(() => {
    console.error("[RouteErrorBoundary]", {
      errorClass,
      reactCode,
      digest,
      isChunkError,
    });
    if (isChunkError) {
      tryOneShotChunkReload("route-error");
    }
  }, [digest, errorClass, isChunkError, reactCode]);

  const handleRetry = async () => {
    if (isChunkError) {
      reloadWindow();
      return;
    }
    await clearCachedChatViewState();
    if (retriedOnceRef.current) {
      reloadWindow();
      return;
    }
    retriedOnceRef.current = true;
    reset();
  };

  const handleReloadFresh = async () => {
    await clearCachedChatViewState();
    reloadWindow();
  };

  return (
    <main
      data-route-error={errorClass}
      data-route-error-code={reactCode || undefined}
      className="flex min-h-dvh items-center justify-center bg-background px-6 text-foreground"
    >
      <div className="w-full max-w-sm text-center">
        <h1 className="text-2xl font-semibold">This view couldn&apos;t load</h1>
        <p className="mt-3 text-sm text-muted-foreground">
          Retry to continue where you left off, or reload fresh if an update just landed.
        </p>
        <div className="mt-5 flex justify-center gap-3">
          <Button type="button" size="standard" onClick={() => void handleRetry()}>
            Retry
          </Button>
          <Button
            type="button"
            variant="outline"
            size="standard"
            onClick={() => void handleReloadFresh()}
          >
            Reload fresh
          </Button>
        </div>
      </div>
    </main>
  );
}
