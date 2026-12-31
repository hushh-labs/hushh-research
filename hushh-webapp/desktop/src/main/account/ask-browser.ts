// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { net } from "electron";
import { createHash } from "node:crypto";

import { openOutside } from "../window-rules";
import { listenOnLoopback, respondWithPage, sameText, secret } from "./loopback";

const WAIT = 10 * 60_000; // A first sign-in can need a second step.

export interface BrowserAnswer {
  code: string;
  /** Kept on this computer. Without it the code of a sign-in is useless. */
  verifier: string;
}

/**
 * Opens one of the website's /desktop pages in the system browser. That page sends a one-time code
 * back to this computer. The answer is null when the person or a newer question ended the wait.
 */
export class BrowserQuestion {
  private stop: (() => void) | undefined;

  cancel() {
    this.stop?.();
  }

  async ask(page: string, details: Record<string, string>): Promise<BrowserAnswer | null> {
    this.cancel();
    if (!(await siteHas(page))) throw new Error("This One server doesn’t support the desktop app yet.");
    const state = secret();
    const verifier = secret();
    const { port, code, stop } = await waitForCode(state);
    this.stop = stop;
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const query = new URLSearchParams({ ...details, challenge, state, port: String(port) });
    openOutside(`${ONE_SITE}${page}?${query}`);
    const answer = await code;
    return answer === null ? null : { code: answer, verifier };
  }
}

/** A website released before this app would leave the person on an error page. */
export async function siteHas(page: string) {
  const response = await net.fetch(`${ONE_SITE}${page}`, { credentials: "omit" });
  return response.status !== 404;
}

async function waitForCode(state: string) {
  const { promise: code, resolve } = Promise.withResolvers<string | null>();
  const listener = await listenOnLoopback((url, response) => {
    const codes = url.searchParams.getAll("code");
    const expected =
      url.pathname === "/done" &&
      sameText(url.searchParams.get("state") ?? "", state) &&
      codes.length === 1 &&
      /^[\w/.-]{20,512}$/.test(codes[0]);
    if (!expected)
      return respondWithPage(response, 404, "One is not waiting for this", "Go back to One and try again.");
    respondWithPage(response, 200, "Go back to One", "You can close this tab.");
    finish(codes[0]);
  });
  const timer = setTimeout(() => finish(null), WAIT);
  function finish(value: string | null) {
    clearTimeout(timer);
    listener.close();
    resolve(value);
  }
  return { port: listener.port, code, stop: () => finish(null) };
}
