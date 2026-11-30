"use client";

import { useEffect, useRef } from "react";
import {
  isChunkLoadError,
  safeErrorClass,
  safeErrorDigest,
  tryOneShotChunkReload,
} from "@/lib/errors/chunk-load-recovery";
import { reloadWindow } from "@/lib/utils/browser-navigation";

type GlobalErrorProps = {
  error: Error & { digest?: string };
  reset: () => void;
};

/**
 * Last-resort App Router boundary.
 *
 * Next's built-in production boundary hides the only useful native diagnostic.
 * Publish only the error class and opaque digest; messages can contain request
 * details and must never cross the native log boundary.
 */
export default function GlobalError({ error, reset }: GlobalErrorProps) {
  const retriedOnceRef = useRef(false);
  const errorClass = safeErrorClass(error);
  const digest = safeErrorDigest(error);
  const isChunkError = isChunkLoadError(error);

  useEffect(() => {
    console.error("[GlobalErrorBoundary]", { errorClass, digest, isChunkError });
    if (isChunkError) {
      tryOneShotChunkReload("global-error");
    }
  }, [digest, errorClass, isChunkError]);

  const handleRetry = () => {
    if (isChunkError || retriedOnceRef.current) {
      reloadWindow();
      return;
    }
    retriedOnceRef.current = true;
    reset();
  };

  return (
    <html lang="en">
      <body>
        <main
          data-native-global-error={errorClass}
          className="flex min-h-dvh items-center justify-center bg-background px-6 text-foreground"
        >
          <div className="w-full max-w-sm text-center">
            <h1 className="text-2xl font-semibold">This page couldn&apos;t load</h1>
            <p className="mt-3 text-sm text-muted-foreground">
              Retry the page, or go back to continue.
            </p>
            <div className="mt-5 flex justify-center gap-3">
              <button
                type="button"
                className="rounded-lg bg-foreground px-4 py-2 text-sm font-[650] text-background"
                onClick={handleRetry}
              >
                Retry
              </button>
              <button
                type="button"
                className="rounded-lg border border-border px-4 py-2 text-sm font-normal"
                onClick={() => window.history.back()}
              >
                Back
              </button>
            </div>
          </div>
        </main>
      </body>
    </html>
  );
}
