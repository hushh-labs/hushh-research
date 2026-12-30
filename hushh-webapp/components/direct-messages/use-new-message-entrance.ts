"use client";

import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

/** After coming back, a refresh fills in what was missed. That is history, not news. */
const QUIET_AFTER_RETURN_MS = 3_000;
/** More rows than this in one update is a catch-up, never a person typing. */
const MOST_NEW_ROWS = 3;

function play(row: HTMLElement) {
  if (typeof row.animate !== "function") return;
  const engine = getComputedStyle(row);
  const milliseconds = parseFloat(engine.getPropertyValue("--morphy-spring-default-duration"));
  // One run, owned by the browser. A CSS animation would start again each time
  // the pane is shown.
  row.animate([
    { opacity: 0, transform: "translate3d(0, 10px, 0)" },
    { opacity: 1, transform: "translate3d(0, 0, 0)" },
  ], {
    duration: Number.isFinite(milliseconds) ? milliseconds : 150,
    easing: engine.getPropertyValue("--morphy-spring-default-ease").trim() || "ease-out",
  });
}

/**
 * A message moves in once, when it is new on this device while the conversation
 * is open. Saved history, a refresh, older pages, coming back to the screen and
 * the change from sending to sent never move.
 *
 * `rows` holds the stable row keys in order. A sent message must keep the key
 * it had while sending. Rows carry their key in `data-message-row`.
 */
export function useNewMessageEntrance(
  list: RefObject<HTMLElement | null>,
  conversation: string | null,
  rows: readonly string[],
  settled: boolean,
) {
  const known = useRef<{ conversation: string | null; keys: Set<string> } | null>(null);
  const quietUntil = useRef(0);
  useEffect(() => {
    const returned = () => {
      if (document.visibilityState === "visible") quietUntil.current = performance.now() + QUIET_AFTER_RETURN_MS;
    };
    document.addEventListener("visibilitychange", returned);
    return () => document.removeEventListener("visibilitychange", returned);
  }, []);
  useLayoutEffect(() => {
    if (settled) return;
    return () => { quietUntil.current = performance.now() + QUIET_AFTER_RETURN_MS; };
  }, [settled]);
  useLayoutEffect(() => {
    if (!settled) return;
    if (known.current?.conversation !== conversation || !known.current) {
      known.current = { conversation, keys: new Set(rows) };
      return;
    }
    const { keys } = known.current;
    let first = rows.length;
    while (first > 0 && !keys.has(rows[first - 1]!)) first -= 1;
    const fresh = rows.slice(first);
    for (const key of rows) keys.add(key);
    if (!fresh.length || fresh.length > MOST_NEW_ROWS || performance.now() < quietUntil.current ||
        window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const nodes = list.current?.querySelectorAll<HTMLElement>("[data-message-row]") ?? [];
    for (const node of nodes) if (fresh.includes(node.dataset.messageRow!)) play(node);
  }, [conversation, list, rows, settled]);
}
