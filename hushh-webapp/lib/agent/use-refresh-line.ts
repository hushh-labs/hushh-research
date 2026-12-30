// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

import { useEffect, useState } from "react";

import { AGENT_REFRESH_MESSAGES } from "@/lib/boot/boot-sequence";
import { isRefreshing, subscribeRefreshing } from "@/lib/progress/refresh-activity";

/** One change needs no words, the rim already shows it. These are for data that keeps arriving. */
const REFRESH_WORDS_AFTER_MS = 1_800;
/** Long enough to read once the words are up. */
const REFRESH_WORDS_MIN_MS = 1_600;

/**
 * One playful line while newer data keeps arriving in chat, or null.
 * It listens only while `active`, so a hidden chat never redraws for it.
 */
export function useRefreshLine(active: boolean): string | null {
  const [line, setLine] = useState<string | null>(null);
  useEffect(() => {
    if (!active) return;
    let shownAt = 0;
    let turn = Math.floor(Math.random() * AGENT_REFRESH_MESSAGES.length);
    let timer: number | undefined;
    const change = () => {
      window.clearTimeout(timer);
      if (isRefreshing()) {
        if (shownAt) return;
        timer = window.setTimeout(() => {
          shownAt = performance.now();
          turn = (turn + 1) % AGENT_REFRESH_MESSAGES.length;
          setLine(AGENT_REFRESH_MESSAGES[turn] ?? null);
        }, REFRESH_WORDS_AFTER_MS);
      } else if (shownAt) {
        timer = window.setTimeout(() => {
          shownAt = 0;
          setLine(null);
        }, Math.max(0, shownAt + REFRESH_WORDS_MIN_MS - performance.now()));
      }
    };
    change();
    const stop = subscribeRefreshing(change);
    return () => {
      stop();
      window.clearTimeout(timer);
      setLine(null);
    };
  }, [active]);
  return line;
}
