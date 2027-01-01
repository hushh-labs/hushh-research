// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { expect, test as base } from "@playwright/test";

import { connect } from "./app";
import { One } from "./one";
import type { Answer } from "./one";

export { expect };

type Unit = "ms" | "MB" | "%" | "tokens/s" | "% reused" | "$";
export type Metric = (name: string, value: number, unit: Unit) => void;

interface TestTools {
  /** The chat, with the vault open. Every area can start here, alone or after others. */
  one: One;
  /** Adds a number to the report. */
  metric: Metric;
  watch: void;
}

/** For one click or wait. Answers have the whole time of the test. */
const ACTION_LIMIT = 10_000;
let afterFailure = false;

export const test = base.extend<TestTools>({
  page: async ({}, use, info) => {
    const { browser, page } = await connect();
    page.setDefaultTimeout(ACTION_LIMIT);
    if (afterFailure) await page.reload(); // Closes whatever the failed test left open.
    await use(page);
    afterFailure = info.status !== info.expectedStatus;
    await browser.close();
  },

  one: async ({ page }, use) => {
    const one = new One(page);
    await one.openChat();
    await use(one);
  },

  metric: async ({}, use, { annotations }) => {
    await use((name, value, unit) => {
      annotations.push({ type: "metric", description: JSON.stringify({ name, value, unit }) });
    });
  },

  /** On its own in every test: no uncaught error, and nothing asked from the internet unless the test says so. */
  watch: [
    async ({ page }, use, info) => {
      const outside: string[] = [];
      const errors: string[] = [];
      const onRequest = (request: { url(): string }) => {
        if (!/^(hussh-app|blob|data):/.test(request.url())) outside.push(request.url());
      };
      const onError = (error: Error) => void errors.push(error.message);
      page.on("request", onRequest);
      page.on("pageerror", onError);
      await use();
      page.off("request", onRequest);
      page.off("pageerror", onError);
      if (info.status !== info.expectedStatus)
        await page.screenshot({ path: info.outputPath("window.png") });
      if (!info.tags.some((tag) => tag === "@cloud-ai" || tag === "@online")) expect(outside, "requests to the internet").toEqual([]);
      expect(errors, "uncaught errors in the page").toEqual([]);
    },
    { auto: true },
  ],
});

/**
 * One file, one area. `ai` says who answers in it: "no" for tests of the app itself, which take the
 * scripted model, "local" for the real one on this computer, and "cloud" for one that costs money.
 */
export function area(ai: "no" | "local" | "cloud", tests: () => void) {
  test.describe("", { tag: `@${ai}-ai` }, tests);
}

/** Needs somebody to answer: the scripted model, or a real one with --model. */
export const ANSWERS = { tag: "@answers" };
/** Needs the internet. Runs only with --online. */
export const ONLINE = { tag: "@online" };
/** Needs a signed-in account. Runs only with --profile, and is the only kind that runs then. */
export const ACCOUNT = { tag: ["@online", "@account"] };
/** Only with the scripted model, for what a real one can't be told to do. */
export const SCRIPTED = { tag: ["@answers", "@scripted"] };

/** Everything worth knowing about the speed of one answer. */
export function reportAnswer(metric: Metric, kind: string, answer: Answer) {
  metric(`${kind}: first words on screen`, answer.firstWordsMs, "ms");
  metric(`${kind}: whole answer`, answer.doneMs, "ms");
  const { timing } = answer;
  if (!timing) return;
  metric(`${kind}: first token`, timing.firstTokenMs, "ms");
  metric(`${kind}: writing speed`, (timing.writtenTokens / timing.writeMs) * 1_000, "tokens/s");
  if (timing.readTokens > 50)
    metric(`${kind}: reading speed`, (timing.readTokens / timing.readMs) * 1_000, "tokens/s");
  metric(`${kind}: context`, (100 * timing.cachedTokens) / (timing.cachedTokens + timing.readTokens), "% reused");
}
