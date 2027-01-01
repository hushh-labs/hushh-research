// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** How fast a real model answers in the app, as a person sees it and as the engine measures it. */

import { PASSWORD } from "../harness/one";
import { area, expect, reportAnswer, test } from "../harness/test";
import { openedApp } from "../harness/app";
import { usage } from "../harness/processes";

area("local", () => {
  test("the first question after unlocking", async ({ one, page, metric }, { annotations }) => {
    await one.call("vault", "lock");
    const ready = page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          const off = window.__HUSHH_DESKTOP__!.models!.onStatus(({ engine }) => {
            if (engine.state !== "ready") return;
            off();
            resolve(Date.now());
          });
        }),
    );
    const unlocking = Date.now();
    await one.call("vault", "unlock", PASSWORD);
    metric("Load the model", (await ready) - unlocking, "ms");
    const answer = await one.ask("What is the capital of Norway?");
    expect(answer.text).toMatch(/oslo/i);
    reportAnswer(metric, "First question", answer);
    const { engine } = await one.call("models", "getStatus");
    annotations.push({ type: "answers on", description: engine.processor === "cpu" ? "processor" : "graphics card" });
  });

  test("short questions once everything is warm", async ({ one, metric }) => {
    await one.ask("What is the capital of Norway?");
    for (const question of ["What color is a lemon?", "How many days are in a week?", "What is 17 times 6?"]) {
      await one.newChat();
      const answer = await one.ask(question);
      expect(answer.status).toBe("done");
      reportAnswer(metric, "Short question", answer);
    }
  });

  test("a longer answer", async ({ one, metric }) => {
    const answer = await one.ask("Write a story of about 200 words about a lighthouse.");
    expect(answer.text.split(/\s+/).length).toBeGreaterThan(100);
    reportAnswer(metric, "200 word story", answer);
    metric("200 word story: longest freeze", answer.longestFreezeMs, "ms");
    metric("Model server after a long answer: memory", usage(openedApp().pid).model.memoryBytes / 2 ** 20, "MB");
  });

  test("a long file to read", async ({ one, page, metric }) => {
    const filler = "The committee reviewed the budget for the harbor and agreed to meet again in spring. ";
    await page.locator("input[type=file]").setInputFiles({
      name: "minutes.txt",
      mimeType: "text/plain",
      buffer: Buffer.from(`${filler.repeat(50)}The new chair is Ingrid Solberg. ${filler.repeat(50)}`),
    });
    const answer = await one.ask("Who is the new chair?");
    expect(answer.text).toMatch(/solberg/i);
    reportAnswer(metric, "8,500 character file", answer);
  });

  test("a request that uses a tool", async ({ one, metric }) => {
    const answer = await one.ask("Add a task to buy stamps.");
    expect(answer.cards).toHaveLength(1);
    reportAnswer(metric, "Add a task", answer);
  });
});
