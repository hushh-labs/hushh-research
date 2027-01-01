// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import type { WebContents } from "electron";

const NAMES: Record<string, string> = {
  "accounts.google.com": "Google",
  "login.microsoftonline.com": "Microsoft",
  "checkout.stripe.com": "Stripe",
  "connect.stripe.com": "Stripe",
};

/**
 * Fills One's blank popup while its page is open in the browser. The popup itself has to stay, so
 * that One's opener and storage checks work when it opens the return page.
 */
export function showWaiting(popup: WebContents, address: string) {
  const { hostname } = new URL(address);
  const input = JSON.stringify({ address, name: NAMES[hostname] ?? hostname });
  popup.executeJavaScript(`(${draw})(${input})`).catch(() => {});
}

function draw({ address, name }: { address: string; name: string }) {
  const add = (tag: string, text: string, onClick?: () => void) => {
    const element = document.createElement(tag);
    element.textContent = text;
    if (onClick) element.addEventListener("click", onClick);
    document.body.append(element);
  };
  const style = document.createElement("style");
  style.textContent = `
    :root { color-scheme: light dark }
    body { font: 16px/1.5 system-ui; display: grid; place-content: center; justify-items: center;
      gap: 12px; min-height: 90vh; margin: 0; padding: 32px; text-align: center }
    h1 { font-size: 22px; margin: 0 }
    p { margin: 0 0 12px; max-width: 34ch }
    button { font: inherit; min-height: 44px; min-width: 220px; border-radius: 12px;
      border: 1px solid GrayText; background: none; color: inherit; cursor: pointer }`;
  document.title = "Continue in your browser";
  document.head.append(style);
  document.body.replaceChildren();
  document.body.removeAttribute("style");
  add("h1", "Continue in your browser");
  add("p", `Finish with ${name} there. This window closes by itself when you are done.`);
  add("button", "Open the browser again", () => location.assign(address));
  add("button", "Cancel", () => window.close());
}
