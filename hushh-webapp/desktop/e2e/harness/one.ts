// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { expect } from "@playwright/test";
import type { Page } from "@playwright/test";

import type { LocalChatMessage } from "../../../lib/desktop/agent";
import type { DesktopBridge } from "../../../lib/desktop/runtime";

type Bridge = Required<DesktopBridge>;
type Result<Call> = Call extends (...args: never[]) => infer Value ? Awaited<Value> : never;
type AnyCalls = Record<string, Record<string, (...args: unknown[]) => unknown>>;

/** With --profile, the one of that account. It never goes into a file or a log. */
export const PASSWORD = process.env.ONE_E2E_VAULT_PASSWORD ?? "a password for tests";

/** New each time. Only letters, because One refuses to save what could be a card number. */
export const newWord = () => String(Date.now()).replace(/\d/g, (digit) => "abcdefghij"[Number(digit)]);

/** How long the chat may take to react before the app goes back to its first page. */
const COVERED_LIMIT = 3_000;

export interface Answer extends LocalChatMessage {
  /** All from the press of Enter. */
  questionShownMs: number;
  firstWordsMs: number;
  doneMs: number;
  /** The longest time the page couldn't react. */
  longestFreezeMs: number;
}

/** What a person does in One's window. */
export class One {
  constructor(readonly page: Page) {}

  get composer() {
    return this.page.getByRole("textbox", { name: "Message One" });
  }
  get lastReply() {
    return this.page.locator("[data-message-role=assistant]").last();
  }
  button(name: string | RegExp) {
    return this.page.getByRole("button", { name, exact: typeof name === "string" });
  }

  /** Calls the app the way One's own pages do. */
  call<Part extends "vault" | "agent" | "models", Name extends keyof Bridge[Part] & string>(
    part: Part,
    name: Name,
    ...args: unknown[]
  ) {
    return this.page.evaluate(
      ({ part, name, args }) => (window.__HUSHH_DESKTOP__ as unknown as AnyCalls)[part][name](...args),
      { part: part as string, name: name as string, args },
    ) as Promise<Result<Bridge[Part][Name]>>;
  }

  /** Gets to an empty chat from wherever the app is, without the first screens. */
  async openChat() {
    const isNew = await this.page.evaluate(async () => {
      const one = window.__HUSHH_DESKTOP__!;
      const { localProfileId } = await one.getLocalPrincipalState!();
      if (!localProfileId) await one.startLocal!();
      return !localProfileId;
    });
    if (isNew) await this.page.reload();
    await this.openVault();
    try {
      await this.newChat(COVERED_LIMIT);
    } catch {
      // An earlier test left the app on another page, or something open over the chat.
      await this.page.goto(new URL("/", this.page.url()).href);
      await this.openVault();
      await this.newChat();
    }
  }

  private async openVault() {
    const vault = await this.call("vault", "status");
    if (vault === "locked") expect(await this.call("vault", "unlock", PASSWORD)).toBe(true);
    if (vault !== "none") return;
    await this.call("vault", "create", PASSWORD);
    // Otherwise the app shows a new recovery key after the next unlock.
    await this.call("vault", "confirmRecoveryKey");
  }

  /** Opens something from the Profile menu at the bottom of the sidebar. */
  async menu(name: string) {
    await this.page.getByTestId("local-sidebar-profile-trigger").click();
    await this.page.getByRole("menuitem", { name, exact: true }).click();
  }

  async newChat(timeout?: number) {
    await this.button("New chat").click({ timeout });
    await expect(this.page.getByRole("heading", { name: "What can I do for you?" })).toBeVisible();
  }

  /** Sends a message and waits for the end of the answer. */
  async ask(text: string) {
    return (await this.send(text)).answer;
  }

  /** Sends a message. The answer is still on its way. */
  async send(text: string) {
    await this.composer.fill(text);
    await this.page.evaluate(watchAnswer);
    await this.composer.press("Enter");
    const answer = this.page.evaluate(() => (window as unknown as { answer: Promise<Answer> }).answer);
    answer.catch(() => {});
    return { answer };
  }
}

/** Runs in the page, so no time is lost between the app and the test. */
function watchAnswer() {
  const TICK = 10;
  const painted = () =>
    new Promise<number>((resolve) => requestAnimationFrame(() => setTimeout(() => resolve(performance.now()))));
  const questions = () => document.querySelectorAll("[data-message-role=user]").length;
  let started = 0;
  let sentAt = "";
  addEventListener(
    "keydown",
    ({ timeStamp }) => {
      started = timeStamp;
      sentAt = new Date().toISOString();
    },
    { capture: true, once: true },
  );
  let longestFreezeMs = 0;
  let last = performance.now();
  const ticking = setInterval(() => {
    const now = performance.now();
    longestFreezeMs = Math.max(longestFreezeMs, now - last - TICK);
    last = now;
  }, TICK);

  const before = questions();
  const questionShown = new Promise<number>((resolve) => {
    const changes = new MutationObserver(() => {
      if (questions() <= before) return;
      changes.disconnect();
      void painted().then(resolve);
    });
    changes.observe(document.body, { childList: true, subtree: true });
  });
  (window as unknown as { answer: Promise<unknown> }).answer = new Promise((resolve) => {
    let firstWords: Promise<number> | undefined;
    const off = window.__HUSHH_DESKTOP__!.agent!.onMessage((message) => {
      if (message.role !== "assistant" || !sentAt || message.createdAt < sentAt) return;
      if (message.text) firstWords ??= painted();
      if (message.status === "running") return;
      off();
      void Promise.all([questionShown, firstWords ?? painted(), painted()]).then(([shown, first, done]) => {
        clearInterval(ticking);
        resolve({
          ...message,
          questionShownMs: shown - started,
          firstWordsMs: first - started,
          doneMs: done - started,
          longestFreezeMs,
        });
      });
    });
  });
}
