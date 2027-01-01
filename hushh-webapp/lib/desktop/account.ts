// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

export type DesktopSignInResult = { customToken: string } | { cancelled: true };

/** What only the system browser can do. It changes things on One's servers, never in the app. */
export type DesktopBrowserTask = { kind: "phone" } | { kind: "documents"; requestId: string };

/** Where a provider's page returns to. `match` is what its address must bring back. */
export type ExpectedReturn = {
  to: string;
  back: string;
  match: Record<string, string>;
  /** True when a One popup is about to go to `to`; otherwise the app opens it at once. */
  popup: boolean;
};

/** The One account in the desktop app. The browser does the sign-in, the page keeps the session. */
export interface DesktopAccountBridge {
  /** One's website for this build, such as https://one.hussh.ai. */
  readonly site: string;
  /** Tells the app who is signed in. Without anyone, nothing leaves this computer. */
  report(userId: string | null): Promise<void>;
  signIn(): Promise<DesktopSignInResult>;
  /** Stops waiting for the browser. */
  cancel(): Promise<void>;
  /** Google's one-time code for the person's private agent, or null when they stopped. */
  googleCode(clientId: string, scopes: string): Promise<string | null>;
  /**
   * Opens a task on One's website. True when the browser sent the person back, which proves nothing:
   * read the result from the server. False when they stopped or it took too long.
   */
  finishInBrowser(task: DesktopBrowserTask): Promise<boolean>;
  /** Names the return of an address that doesn't carry its own, such as Stripe's. */
  expectReturn(expected: ExpectedReturn): Promise<boolean>;
  /** A provider came back and no popup was waiting for it. The path is one of One's. */
  onReturn(listener: (path: string) => void): () => void;
  /** The computer goes to sleep or its screen locks, so the vault must lock too. */
  onLock(listener: () => void): () => void;
}

export function desktopAccount(): DesktopAccountBridge | null {
  return typeof window === "undefined" ? null : (window.__HUSHH_DESKTOP__?.account ?? null);
}

/** The web address One's servers and Google know this page by. In a browser, its own origin. */
export function oneWebOrigin(): string {
  return desktopAccount()?.site ?? window.location.origin;
}

/** Electron puts its own words in front of the app's message. */
export function desktopErrorText(cause: unknown): string {
  return cause instanceof Error ? cause.message.replace(/^.*Error: /, "") : "";
}
