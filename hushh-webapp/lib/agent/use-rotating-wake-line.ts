// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

import { useEffect, useState } from "react";

import { AGENT_WAKE_MESSAGES } from "@/lib/boot/boot-sequence";

export const WAKE_LINE_FIRST = "Starting your agent…";
export const WAKE_LINE_ROTATE_MS = 2_400;

/** The playful lines only, in a fresh order for each start. */
export function shuffledWakeLines(random: () => number = Math.random): string[] {
  const lines: string[] = AGENT_WAKE_MESSAGES.slice(1);
  for (let index = lines.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [lines[index], lines[swap]] = [lines[swap]!, lines[index]!];
  }
  return lines;
}

/**
 * The header line while the agent really is starting. It opens plainly, then
 * rotates the Hussh wake lines so a longer start reads as progress, not a hang.
 * Only call it with `active` true for a confirmed start: a slow reply from an
 * agent that is already up is "Thinking", never a start.
 */
export function useRotatingWakeLine(active: boolean): string {
  const [line, setLine] = useState(WAKE_LINE_FIRST);
  useEffect(() => {
    setLine(WAKE_LINE_FIRST);
    if (!active) return;
    const lines = shuffledWakeLines();
    let index = 0;
    const timer = window.setInterval(() => {
      setLine(lines[index % lines.length] ?? WAKE_LINE_FIRST);
      index += 1;
    }, WAKE_LINE_ROTATE_MS);
    return () => window.clearInterval(timer);
  }, [active]);
  return active ? line : WAKE_LINE_FIRST;
}
