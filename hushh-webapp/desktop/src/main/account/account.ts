// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { net, powerMonitor } from "electron";
import { createHash } from "node:crypto";

import type { DesktopSignInResult } from "../../../../lib/desktop/account";
import type { Desktop } from "../desktop";
import { BrowserQuestion } from "./ask-browser";
import type { BrowserAnswer } from "./ask-browser";
import { secret } from "./loopback";

const SIGN_IN_PAGE = "/desktop/sign-in";
const TASK_PAGE = "/desktop/continue";
/** Long enough to unlock a vault, choose files and upload their encrypted copies. */
const TASK_WAIT = 30 * 60_000;
const CLIENT_ID = /^[0-9]{4,32}-[a-z0-9]{8,64}\.apps\.googleusercontent\.com$/;
const SCOPES = /^[\w:/. -]{1,2000}$/;

/** The One account in use, or none. The page holds the session itself and reports who it is. */
export class Account {
  userId: string | null = null;
  private readonly listeners: ((userId: string | null) => void)[] = [];

  onChange(listener: (userId: string | null) => void) {
    this.listeners.push(listener);
  }

  set(userId: string | null) {
    if (userId === this.userId) return;
    this.userId = userId;
    this.listeners.forEach((listener) => listener(userId));
  }
}

/** Google refuses sign-in inside app windows, so it happens in the system browser. */
export function addAccount(desktop: Desktop): Account {
  const account = new Account();
  const question = new BrowserQuestion();
  desktop.onQuit(() => question.cancel());

  const lock = () => desktop.tell("account:lock", true);
  powerMonitor.on("suspend", lock);
  powerMonitor.on("lock-screen", lock);

  desktop.answer("account:report", async (userId) =>
    account.set(typeof userId === "string" && userId.length <= 256 ? userId || null : null),
  );
  desktop.answer("account:cancel", async () => question.cancel());
  desktop.answer("account:sign-in", async (): Promise<DesktopSignInResult> => {
    const answer = await question.ask(SIGN_IN_PAGE, {});
    if (!answer) return { cancelled: true };
    desktop.show();
    try {
      return { customToken: await exchange(answer) };
    } catch (error) {
      if (answer.signal.aborted) return { cancelled: true };
      throw error;
    }
  });
  desktop.answer("account:google-code", async (clientId, scopes) => {
    if (typeof clientId !== "string" || !CLIENT_ID.test(clientId)) throw new Error("Unknown client");
    if (typeof scopes !== "string" || !SCOPES.test(scopes)) throw new Error("Unknown scopes");
    const answer = await question.ask(SIGN_IN_PAGE, { client: clientId, scopes });
    if (answer) desktop.show();
    return answer?.code ?? null;
  });
  desktop.answer("account:finish-in-browser", async (value) => {
    const task = readTask(value);
    const { userId } = account;
    if (!task || !userId) throw new Error("Sign in to One first.");
    const details = { ...task, account: accountMark(userId) };
    const answer = await question.ask(TASK_PAGE, details, { expected: /^done$/, wait: TASK_WAIT });
    if (!answer) return false;
    desktop.show();
    return account.userId === userId;
  });
  return account;
}

function readTask(value: unknown): Record<string, string> | null {
  const { kind, requestId } = (value ?? {}) as Record<string, unknown>;
  if (kind === "phone") return { task: kind };
  if (kind !== "documents" || typeof requestId !== "string") return null;
  return /^[0-9a-f-]{36}$/.test(requestId) ? { task: kind, request: requestId } : null;
}

/** Lets the website's page see whether it has the same account, without naming it. */
function accountMark(userId: string) {
  const salt = secret();
  return `${salt}.${createHash("sha256").update(`${salt}:${userId}`).digest("base64url")}`;
}

async function exchange({ code, verifier, signal }: BrowserAnswer): Promise<string> {
  const response = await net.fetch(`${ONE_SITE}/api/auth/desktop/exchange`, {
    method: "POST",
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, code_verifier: verifier }),
  });
  const body = await response.json().catch(() => null);
  signal.throwIfAborted();
  if (!response.ok || typeof body?.custom_token !== "string")
    throw new Error(body?.detail?.message || "Sign-in did not finish. Try again.");
  return body.custom_token;
}
