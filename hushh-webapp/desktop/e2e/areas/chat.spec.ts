// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { ANSWERS, area, expect, SCRIPTED, test } from "../harness/test";
import { run } from "../harness/run";

area("no", () => {
  test("a question gets an answer", ANSWERS, async ({ one, page, metric }) => {
    const answer = await one.ask("What is 17 times 6?");
    expect(answer.status).toBe("done");
    await expect(page.locator("[data-message-role=user]").last()).toContainText("17 times 6");
    await expect(one.lastReply).toContainText(run.model ? "102" : "You said: What is 17 times 6?");
    metric("Question on screen after Enter", answer.questionShownMs, "ms");
    if (!run.model) metric("The app's own part of a short answer", answer.doneMs, "ms");
  });

  test("Stop ends an answer and keeps what is there", ANSWERS, async ({ one }) => {
    const { answer } = await one.send("Write a long story about a harbor.");
    await expect(one.lastReply).toContainText(/\w+ \w+/);
    await one.button("Stop").click();
    expect((await answer).status).toBe("stopped");
    await expect(one.lastReply).toContainText("You stopped this answer.");
    await expect(one.lastReply.getByRole("button", { name: "Try again" })).toBeVisible();
  });

  test("a second question knows the chat, and the chat gets a name", ANSWERS, async ({ one }) => {
    const first = await one.ask("Which is bigger, a cat or a horse?");
    const second = await one.ask("Thank you.");
    expect(second.chatId).toBe(first.chatId);
    expect(await one.call("agent", "openChat", first.chatId)).toHaveLength(4);
    const [newest] = await one.call("agent", "listChats");
    expect(newest.title).toBe("Which is bigger, a cat or a horse?");
  });

  test("One reads an attached file", ANSWERS, async ({ one, page }) => {
    await page.locator("input[type=file]").setInputFiles({
      name: "notes.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Meeting notes. The code word is kestrel. Bring coffee."),
    });
    await expect(page.getByText("notes.txt")).toBeVisible();
    await one.ask("What is the code word in this file?");
    await expect(one.lastReply).toContainText(/kestrel/i);
  });

  test("a message sent while One answers waits, and goes out next", ANSWERS, async ({ one }) => {
    const { answer } = await one.send("Write a long story about a harbor.");
    await expect(one.lastReply).toContainText(/\w+ \w+/);
    await one.composer.fill("What is 17 times 6?");
    await one.composer.press("Enter");
    await expect(one.composer).toHaveValue("");
    await one.button("Stop").first().click();
    const { chatId } = await answer;
    await expect.poll(async () => (await one.call("agent", "openChat", chatId)).at(-1)?.status).toBe("done");
    expect((await one.call("agent", "openChat", chatId)).map(({ role }) => role)).toEqual(["user", "assistant", "user", "assistant"]);
  });

  test("a long answer doesn't freeze the window", SCRIPTED, async ({ one, metric }) => {
    const answer = await one.ask("Write a long story about a harbor.");
    expect(answer.status).toBe("done");
    await expect(one.lastReply).toContainText("Paragraph 60.");
    metric("Longest freeze during a 2,300 word answer", answer.longestFreezeMs, "ms");
  });

  test("a model that crashes is reported, and works again", SCRIPTED, async ({ one }) => {
    const answer = await one.ask("Please crash now.");
    expect(answer.status).toBe("failed");
    await expect(one.lastReply).toContainText("The model stopped while answering.");
    expect((await one.ask("Are you back?")).status).toBe("done");
  });
});
