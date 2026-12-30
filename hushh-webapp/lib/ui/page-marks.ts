// SPDX-FileCopyrightText: 2026 Hussh
// SPDX-License-Identifier: Apache-2.0

/**
 * Which screens and panes are in the page right now, written once as
 * `data-mark-<name>` on <html> and mirrored to <body> for body selectors.
 *
 * Shared chrome is styled by what the page contains. Asking that with
 * `html:has(...)` made the browser re-check the whole document on every change:
 * 80 to 110 ms of style work to open a drawer, against about 30 ms without it.
 * Write `html[data-mark-name]` instead. A selector with several classes or
 * attributes repeats the attribute, which keeps the rule as strong as before.
 *
 * One attribute per mark, never one list: a change to a shared attribute makes
 * the browser re-check the rules of every mark, 1,550 elements to open Dashboard.
 */
export const PAGE_MARKS = {
  "account-preview": "[data-profile-account-preview-root]",
  "calendar": "[data-calendar-presentation]",
  "calendar-board": "[data-calendar-account-board]",
  "chat-active": "[data-app-chat-active]",
  "chat-dock": '[data-app-inline-measure="bottom-chrome"][data-app-chat-active]',
  "chat-portrait": '.agent-chat-header[data-agent-header-layout="portrait"]',
  "connect": "[data-connect-page]:not([data-retained-tab-pane][hidden] *)",
  "connect-type": '[data-connect-type-scale="page"]',
  "consent": '[data-consent-presentation="workspace"]',
  "feed": "[data-feed-page]:not([data-retained-tab-pane][hidden] *)",
  "launcher": '[data-one-launcher-root="true"]',
  "location-onboarding": '[data-testid="one-location-onboarding"]',
  "location-type": '[data-location-type-scale="connect"]',
  "messages": "[data-direct-message-page]",
  "messages-command": '[data-messages-dock][data-command-active="true"], [data-messages-dock] [data-command-active="true"]',
  "native-seat": '[data-native-workspace-seat="true"], [data-native-navigation-reservation]',
  "one-type": '[data-one-type-scale="16-14-12"]',
  "places-or-wallet": "[data-location-page], [data-location-hub], [data-wallet-hub]",
  "profile-account": ".profile-account-content:not(.profile-pane-sheet *)",
  "profile-full": '.native-feature-page[data-native-feature-pane="profile"][data-state="open"], [data-testid="profile-pane"][data-state="open"]',
  "profile-home": ".profile-home-screen:not(.profile-pane-sheet *)",
  "profile-pane": ".profile-pane-scroll-root",
  "profile-pane-open": '.profile-pane-sheet[data-state="open"]',
  "profile-stack": '[data-profile-stack="true"]:not(.profile-pane-sheet *)',
  "profile-type": "[data-profile-type-scale]",
  "profile-type-page": '[data-profile-type-scale="page"]:not([data-retained-tab-pane][hidden] *)',
  "save-location": '[data-testid="save-location-modal"]',
  "style-settings": '.profile-pane-scroll-root [data-testid="style-settings"]',
  "top-bar": "[data-app-top-bar]",
  "voice-typing": '[data-voice-mode="typing"]',
} as const;

/** Runs inline before the first paint, so it may not use anything outside itself. */
export function startPageMarks(marks: Record<string, string>): void {
  const names = Object.keys(marks);
  // These frequent tab changes have only html and :root consumers.
  const rootOnly = ["chat-active", "chat-dock", "chat-portrait", "feed", "profile-type-page"];
  const bodyNames = names.filter((name) => !rootOnly.includes(name));
  const any = names.map((name) => marks[name]).join(",");
  const attributes = Array.from(new Set((any.match(/\[[\w-]+/g) || []).map((part) => part.slice(1))));
  // Elements a mark asks about from below: "inside a hidden tab", "in an open dock".
  const around = "[data-retained-tab-pane],[data-messages-dock],.profile-pane-sheet,.profile-pane-scroll-root";
  let written: string[] = [];
  let carriers: Element[] = [];
  // An attribute counts only on an element that carries a mark, did, or surrounds
  // one, also when it just lost that name. data-testid and data-state change all over the page.
  const counts = (node: Node) =>
    node instanceof Element && (carriers.some((carrier) => node.contains(carrier)) || node.matches(any) || node.matches(around));
  const holds = (node: Node) =>
    node instanceof Element && (node.matches(any) || node.querySelector(any) !== null);
  const write = () => {
    const found = Array.from(document.querySelectorAll(any));
    const value = names.filter((name) => found.some((element) => element.matches(marks[name] as string)));
    for (const element of [document.documentElement, document.body]) {
      if (!element) continue;
      for (const name of element === document.body ? bodyNames : names) {
        const on = value.includes(name);
        if (element.hasAttribute("data-mark-" + name) !== on) element.toggleAttribute("data-mark-" + name, on);
      }
    }
    written = value;
    carriers = found;
  };
  // The observer runs before the next frame, so a screen never paints without its mark.
  // One observer for the whole page is allowed here only: about 0.01 ms for each streamed
  // word on a processor slowed four times, in place of 50 ms or more for each drawer.
  new MutationObserver((records) => {
    const changed = records.some((record) => (record.type === "attributes" && counts(record.target)) ||
      Array.from(record.addedNodes).some((node) => node === document.body || holds(node)) ||
      (written.length > 0 && Array.from(record.removedNodes).some(holds)));
    if (changed) write();
  }).observe(document, { attributeFilter: attributes, childList: true, subtree: true });
  write();
}

export const PAGE_MARKS_SCRIPT = `try{(${startPageMarks.toString()})(${JSON.stringify(PAGE_MARKS)})}catch(e){}`;
