// SPDX-License-Identifier: Apache-2.0
"use client";

import { reloadWindow } from "@/lib/utils/browser-navigation";

export const CHUNK_RELOAD_COOLDOWN_MS = 30_000;

const CHUNK_LOAD_MESSAGE_PATTERN =
  /Loading (?:CSS )?chunk [\w-]+ failed|Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Cannot read properties of undefined \(reading 'call'\)/i;

export function safeErrorClass(error: unknown): string {
  const rawName =
    error && typeof error === "object" && "name" in error
      ? String((error as { name?: unknown }).name || "Error")
      : "Error";
  return rawName.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 48) || "Error";
}

export function safeReactErrorCode(error: unknown): string {
  if (!error || typeof error !== "object" || !("message" in error)) {
    return "";
  }
  const message = typeof (error as { message?: unknown }).message === "string"
    ? (error as { message: string }).message
    : "";
  const minifiedMatch = /Minified React error #(\d+)/i.exec(message);
  if (minifiedMatch?.[1]) {
    return `react-${minifiedMatch[1]}`;
  }
  if (/Maximum update depth exceeded/i.test(message)) {
    return "react-185";
  }
  if (/Rendered (?:more|fewer) hooks than/i.test(message)) {
    return "react-310";
  }
  return "";
}

export function safeErrorDigest(error: unknown): string {
  if (!error || typeof error !== "object" || !("digest" in error)) {
    return "";
  }
  return String((error as { digest?: unknown }).digest || "").slice(0, 96);
}

export function isChunkLoadError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { name?: unknown; message?: unknown };
  if (candidate.name === "ChunkLoadError") {
    return true;
  }
  const message = typeof candidate.message === "string" ? candidate.message : "";
  return CHUNK_LOAD_MESSAGE_PATTERN.test(message);
}

export function tryOneShotChunkReload(scopeKey = "app"): boolean {
  if (typeof window === "undefined") return false;
  const pathname = window.location?.pathname || "/";
  const storageKey = `hussh:chunk-reload:${scopeKey}:${pathname}`;
  const now = Date.now();
  try {
    const previousRaw = window.sessionStorage.getItem(storageKey);
    const previousAt = previousRaw !== null ? Number(previousRaw) : Number.NaN;
    if (
      Number.isFinite(previousAt) &&
      previousAt > 0 &&
      now - previousAt < CHUNK_RELOAD_COOLDOWN_MS
    ) {
      return false;
    }
    window.sessionStorage.setItem(storageKey, String(now));
  } catch {
    return false;
  }
  reloadWindow();
  return true;
}
