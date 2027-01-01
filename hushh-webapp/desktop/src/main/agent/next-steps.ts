// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { readNextActions } from "../../../../lib/agent/follow-up-suggestions";

const OPENS = "[[next:";
/** An answer that was cut off has no closing brackets. */
const LINE = /\s*\[\[next:(.*?)(?:\]\]|$)/gis;

/**
 * The words for the person, without the line that becomes buttons. While the answer is still being
 * written, an end that may turn into that line is held back. Like closing_line.py in consent-protocol.
 */
export function withoutNextSteps(text: string, finished = false) {
  const rest = text.replace(LINE, "");
  if (finished) return rest;
  const lower = rest.toLowerCase();
  for (let size = Math.min(OPENS.length - 1, rest.length); size > 0; size -= 1)
    if (OPENS.startsWith(lower.slice(-size))) return rest.slice(0, -size);
  return rest;
}

/** Two to four buttons, or null. A button sends exactly the words it shows. */
export function nextSteps(text: string) {
  const line = [...text.matchAll(LINE)].at(-1)?.[1];
  if (!line) return null;
  const steps = line.split("|").map((step) => step.replace(/\s+/g, " ").trim());
  return readNextActions(steps.filter(Boolean).slice(0, 4));
}
