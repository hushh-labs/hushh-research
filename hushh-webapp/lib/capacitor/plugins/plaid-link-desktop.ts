// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { WebPlugin } from "@capacitor/core";

import type { HushhPlaidLinkPlugin, HushhPlaidLinkResult } from "@/lib/capacitor/plaid-link";

/** Plaid in the One desktop app, which opens it in a window of its own. */
export class HushhPlaidLinkDesktop extends WebPlugin implements HushhPlaidLinkPlugin {
  async isAvailable() {
    return { available: window.__HUSHH_DESKTOP__?.bank !== undefined };
  }

  async open({ token }: { token: string }): Promise<HushhPlaidLinkResult> {
    const bank = window.__HUSHH_DESKTOP__?.bank;
    if (!bank) throw new Error("Plaid can't open here.");
    this.notifyListeners("plaidLinkEvent", { eventName: "OPEN", metadata: {} });
    return bank.connect(token);
  }
}
