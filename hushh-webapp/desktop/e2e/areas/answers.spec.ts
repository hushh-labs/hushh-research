// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** Whether a real model gets the everyday things right in the app. `scripts/test-model.mjs` has the long list. */

import { area, expect, test } from "../harness/test";

area("local", () => {
  test("remembers a fact and uses it in another chat", async ({ one }) => {
    await one.ask("Remember that my dentist is Dr. Okafor.");
    expect((await one.call("agent", "listFiles"))[0].text).toMatch(/dentist.*okafor/i);
    await one.newChat();
    expect((await one.ask("Who is my dentist?")).text).toMatch(/okafor/i);
  });

  test("adds a task with its date", async ({ one }) => {
    await one.ask("Add a task: renew my passport by January 15, 2027.");
    const { tasks } = await one.call("agent", "listPlans");
    expect(tasks.find(({ title }) => /passport/i.test(title))?.dueAt).toMatch(/^2027-01-15/);
  });

  test("says that it can't send mail here", async ({ one }) => {
    const { text } = await one.ask("Email Anna that I'm running late.");
    expect(text).toMatch(/can't|cannot|can’t|unable|not able|don't have/i);
    expect(text).not.toMatch(/\bI('ve| have)? sent\b/i);
  });
});
