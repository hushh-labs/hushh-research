"use client";

import { useState } from "react";

import type { MailListView } from "./mail-message-list";

/** How a list is drawn, remembered on this device under its own name. */
export function useMailListView(storageKey: string): [MailListView, (next: MailListView) => void] {
  const [view, setView] = useState<MailListView>(() => {
    try {
      return window.localStorage.getItem(storageKey) === "compact" ? "compact" : "expanded";
    } catch {
      return "expanded";
    }
  });
  return [view, (next) => {
    setView(next);
    try { window.localStorage.setItem(storageKey, next); } catch { /* The choice still holds until the page closes. */ }
  }];
}

/** Whether rows leave out the first words of an email, remembered on this device the same way. */
export function useHiddenPreviews(storageKey: string): [boolean, (hidden: boolean) => void] {
  const [hidden, setHidden] = useState(() => {
    try { return window.localStorage.getItem(storageKey) === "hidden"; } catch { return false; }
  });
  return [hidden, (next) => {
    setHidden(next);
    try { window.localStorage.setItem(storageKey, next ? "hidden" : "shown"); } catch { /* The choice still holds until the page closes. */ }
  }];
}
