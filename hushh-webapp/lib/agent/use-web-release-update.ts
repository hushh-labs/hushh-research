// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Capacitor } from "@capacitor/core";
import { probeLiveWebRelease } from "@/lib/services/web-release-probe";

const RELEASE_META_NAME = "x-hushh-web-release";
const REFRESH_DRAFT_KEY = "hussh.one.refreshDraft.v1";
const REFRESH_DRAFT_TTL_MS = 60_000;
const VISIBILITY_CHECK_MIN_INTERVAL_MS = 5 * 60_000;
const SHA_RE = /^[a-f0-9]{40}$/;

type StoredRefreshDraft = {
  ownerId: string;
  text: string;
  savedAt: number;
};

function readInitialWebRelease(): string | null {
  if (typeof document === "undefined") return null;
  const value = document
    .querySelector(`meta[name="${RELEASE_META_NAME}"]`)
    ?.getAttribute("content")
    ?.trim();
  return value && SHA_RE.test(value) ? value : null;
}

export function saveRefreshComposerDraft(
  ownerId: string | null | undefined,
  text: string,
): void {
  if (typeof window === "undefined" || !ownerId || !text.trim()) return;
  try {
    const payload: StoredRefreshDraft = {
      ownerId,
      text,
      savedAt: Date.now(),
    };
    window.sessionStorage.setItem(REFRESH_DRAFT_KEY, JSON.stringify(payload));
  } catch {
    // Storage may be unavailable in restricted contexts; never block refresh.
  }
}

export function consumeRefreshComposerDraft(
  ownerId: string | null | undefined,
): string | null {
  if (typeof window === "undefined" || !ownerId) return null;
  try {
    const raw = window.sessionStorage.getItem(REFRESH_DRAFT_KEY);
    if (!raw) return null;
    window.sessionStorage.removeItem(REFRESH_DRAFT_KEY);
    const parsed = JSON.parse(raw) as Partial<StoredRefreshDraft> | null;
    if (
      !parsed ||
      parsed.ownerId !== ownerId ||
      typeof parsed.text !== "string" ||
      !parsed.text.trim() ||
      typeof parsed.savedAt !== "number" ||
      Date.now() - parsed.savedAt > REFRESH_DRAFT_TTL_MS
    ) {
      return null;
    }
    return parsed.text;
  } catch {
    return null;
  }
}

/**
 * Lightweight, zero-polling web deploy detector. Checks `HEAD /` at most once
 * every 5 minutes when an idle tab becomes visible and compares against the
 * initial `<meta name="x-hushh-web-release">` stamped by the server.
 */
export function useWebReleaseUpdate(options: {
  ownerId: string | null | undefined;
  busy: boolean;
}) {
  const { ownerId, busy } = options;
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const initialReleaseRef = useRef<string | null>(null);
  const lastCheckAtRef = useRef(0);
  const busyRef = useRef(busy);

  useEffect(() => {
    busyRef.current = busy;
  }, [busy]);

  useEffect(() => {
    if (typeof window === "undefined" || Capacitor.isNativePlatform()) return;
    const initial = readInitialWebRelease();
    if (!initial) return;
    initialReleaseRef.current = initial;

    const checkOnReturn = async () => {
      if (document.visibilityState !== "visible" || busyRef.current) return;
      const now = Date.now();
      if (now - lastCheckAtRef.current < VISIBILITY_CHECK_MIN_INTERVAL_MS) return;
      lastCheckAtRef.current = now;
      const live = await probeLiveWebRelease();
      if (live && live !== initialReleaseRef.current) {
        setUpdateAvailable(true);
      }
    };

    const handleVisibility = () => {
      void checkOnReturn();
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, []);

  const refreshWithDraft = useCallback(
    (draftText: string) => {
      saveRefreshComposerDraft(ownerId, draftText);
      if (typeof window !== "undefined") {
        window.location.reload();
      }
    },
    [ownerId],
  );

  return { updateAvailable, refreshWithDraft };
}
