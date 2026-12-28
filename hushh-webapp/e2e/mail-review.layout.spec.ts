import { expect, type Locator, test } from "@playwright/test";

import { buildMailWorkspaceFixture } from "./fixtures/build-mail-workspace";
import { awaitProductFont } from "./fixtures/product-font";

let fixture: Awaited<ReturnType<typeof buildMailWorkspaceFixture>>;

test.beforeAll(async () => {
  fixture = await buildMailWorkspaceFixture(true, {
    entry: "e2e/fixtures/mail-review.tsx",
    aliases: {
      "@/lib/services/mail-followups-service": "e2e/fixtures/mail-review-directions.ts",
      "@/lib/services/pod-scheduled-tasks": "e2e/fixtures/mail-review-directions.ts",
    },
  });
});

test.afterAll(() => fixture?.dispose());

async function checkLayout(dialog: Locator) {
  await expect(dialog.locator("h2")).toHaveCSS("font-size", "16px");
  await expect(dialog.locator("h3, strong").first()).toHaveCSS("font-size", "14px");
  await expect(dialog.getByRole("paragraph").filter({ hasText: "neha@owner.example" })).toHaveCSS("font-size", "12px");
  await checkFit(dialog);
}
async function checkFit(dialog: Locator) {
  await expect(dialog).toBeVisible();
  const dimensions = await dialog.evaluate(element => ({
    overflow: element.scrollWidth - element.clientWidth,
    buttons: Array.from(element.querySelectorAll("button"))
      .filter(button => button.offsetHeight > 0)
      .map(button => ({ label: button.innerText, size: Math.min(button.offsetHeight, button.offsetWidth) })),
  }));
  expect(dimensions.overflow).toBeLessThanOrEqual(1);
  for (const { label, size } of dimensions.buttons) expect(size, label).toBeGreaterThanOrEqual(44);
}

const choices = {
  Professional: ["Request a date for the signed document", "Clarify who needs to sign the document"],
  Friendly: ["Gently check how the signed document is coming along", "Offer help with the lab document"],
  Firm: ["Ask for a clear deadline for the signed document", "Flag that the lab needs the signed copy to proceed"],
  Brief: ["Get the signed copy", "Check the lab deadline"],
};

const draftDelay = 750;
const reviewDrafts = {
  "0": {
    to: "the.laboratory.office.contact.for.signed.documents@department.university.example", subject: "Re: Signed document from the laboratory office, with every page",
    body: "Hi Sam,\n\nThe lab needs the signed copy before the next step.\n\nWhen could you send it?\n\nBest,\nNeha",
  },
  "source-a": {
    to: "lab-a@example.test", subject: "Re: Willow prototype",
    body: "Hi Sharukhan,\n\nThanks for the note about the Willow checklist.\n\nWhen do you need it for review?\n\nRegards,\nNeha",
  },
};
const trackedOptions = ["Ask when the checklist is due", "Clarify the Willow review scope"];

async function openDraft(choice: Locator, source: keyof typeof reviewDrafts) {
  const page = choice.page();
  const draft = reviewDrafts[source];
  // Measure in browser time, from the actual click to the first frame with visible feedback.
  await choice.evaluate(element => {
    element.addEventListener("click", () => {
      performance.clearMeasures("feedback");
      performance.clearMeasures("review");
      performance.mark("choice");
      function frame() {
        if (!performance.getEntriesByName("feedback").length &&
          document.querySelector('[aria-label="Message"][aria-busy="true"]')?.getClientRects().length) {
          performance.measure("feedback", "choice");
        }
        if (document.querySelector<HTMLTextAreaElement>('[aria-label="Message"]')?.value) {
          performance.measure("review", "choice");
        } else if (document.querySelector('[role="dialog"]')) requestAnimationFrame(frame);
      }
      requestAnimationFrame(frame);
    }, { once: true });
  });
  await choice.click();
  const editor = page.getByRole("dialog", { name: "Reply" });
  await expect(editor.getByText("Preparing your draft…")).toBeVisible();
  // Who it goes to and the subject arrive later, and long ones never move the message.
  const messageTop = () => editor.getByLabel("Message", { exact: true }).evaluate(element => element.offsetTop);
  const top = await messageTop();
  await expect(editor.getByLabel("Message", { exact: true })).toHaveValue(draft.body);
  await page.waitForFunction(() => performance.getEntriesByName("review").length > 0);
  const timing = await page.evaluate(() => ({
    feedbackMs: performance.getEntriesByName("feedback")[0]?.duration,
    reviewMs: performance.getEntriesByName("review")[0]?.duration,
  }));
  await test.info().attach("timing-" + source, { body: JSON.stringify(timing), contentType: "application/json" });
  expect(timing.feedbackMs).toBeLessThan(draftDelay);
  expect(timing.reviewMs).toBeGreaterThanOrEqual(draftDelay);
  await expect(editor.getByRole("heading", { name: "Reply" })).toHaveCSS("font-size", "16px");
  await expect(editor.getByLabel("Message", { exact: true })).toHaveCSS("font-size", page.viewportSize()!.width <= 767 ? "16px" : "12px");
  await expect(editor.getByRole("button", { name: "Confirm and send", exact: true })).toHaveCSS("font-size", "12px");
  await expect(editor.getByRole("button", { name: "Confirm and send", exact: true })).toHaveCSS("border-radius", "9999px");
  await expect(editor.getByLabel("Subject")).toHaveValue(draft.subject);
  await expect(editor.getByRole("list", { name: "To recipients" })).toContainText(draft.to);
  expect(await messageTop()).toBe(top);
  // On a short screen the form scrolls, and a long subject still fits in its own row.
  const { width, height } = page.viewportSize()!;
  await page.setViewportSize({ width, height: 420 });
  expect(await editor.getByLabel("Subject").evaluate(element => element.closest("div:has(> label)")!.clientHeight - element.offsetHeight)).toBeGreaterThanOrEqual(0);
  await page.setViewportSize({ width, height });
  await expect(editor.getByRole("button", { name: "Confirm and send", exact: true })).toBeEnabled();
  await page.screenshot({ path: test.info().outputPath("draft-" + source + ".png") });
  await editor.getByRole("button", { name: "Attach files", exact: true }).click({ trial: true, timeout: 2000 });
  const text = editor.getByLabel("Message", { exact: true });
  await text.fill(draft.body + "\nPS Thanks again.");
  await expect(text).toHaveValue(draft.body + "\nPS Thanks again.");
  await expect(page.locator("html")).not.toHaveAttribute("data-sent", "true");
  await page.keyboard.press("Escape");
  await editor.getByRole("button", { name: "Discard", exact: true }).click();
  await expect(editor).toBeHidden();
}

for (const theme of ["light", "dark"]) for (const width of [360, 390, 1280]) {
  test(`Mail review, drafting and conversation dialogs fit ${width}px in ${theme}`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
    const drafts: string[] = [];
    await page.exposeFunction("mailReviewChoices", (request: { source: string; tone: keyof typeof choices }) => {
      if (request.source === "source-a") return trackedOptions;
      expect(request).toMatchObject({ source: "0", purpose: "follow_up", box: { account: "lab", connection: "grant" } });
      return choices[request.tone];
    });
    await page.exposeFunction("mailReviewDraft", async (request: { source: keyof typeof reviewDrafts }) => {
      drafts.push(request.source);
      expect(request).toMatchObject(request.source === "0" ? {
        box: { account: "lab", connection: "grant" },
        writing: { purpose: "follow_up", note: choices.Brief[1], tone: "Brief" },
      } : {
        box: { account: "a", connection: "slot-a" },
        writing: { purpose: "reply", note: trackedOptions[0], tone: "Professional" },
      });
      await new Promise(resolve => setTimeout(resolve, draftDelay));
      return reviewDrafts[request.source];
    });
    await page.setViewportSize({ width, height: 800 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.route(/\/(?:_next\/image.*|brand\/)hushh-mark\.png/, route =>
      route.fulfill({ path: "public/brand/hushh-mark.png" }));
    await page.route("http://localhost/fixture.js", route =>
      route.fulfill({ contentType: "application/javascript; charset=utf-8", body: fixture.script }));
    await page.route("http://localhost/mail-review", route => route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><html class="${theme}" data-journey="board"><head><meta charset="utf-8">
        <meta name="viewport" content="width=device-width,initial-scale=1">
        <style>${fixture.css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
    }));
    await page.goto("http://localhost/mail-review");
    await awaitProductFont(page);

    const review = page.getByRole("dialog", { name: "Emails to review" });
    await checkLayout(review);
    await expect(review.getByRole("listitem")).toHaveCount(4);
    await review.getByRole("button", { name: /Get the signed document/ }).click();

    const guidance = page.getByRole("dialog", { name: "Follow up with One" });
    await checkLayout(guidance);
    await expect(guidance.getByRole("textbox")).toHaveCSS("font-size", width <= 767 ? "16px" : "12px");
    await expect.poll(() => guidance.locator("[data-hushh-mark] img")
      .evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    await expect(guidance.getByRole("button", { name: "Professional" })).toHaveAttribute("aria-pressed", "true");
    for (const [style, options] of Object.entries(choices)) {
      const button = guidance.getByRole("button", { name: style, exact: true });
      await button.hover();
      await button.click();
      await expect(button).toHaveAttribute("aria-pressed", "true");
      await expect(guidance.getByRole("textbox")).toHaveValue("");
      await expect(guidance.getByRole("button", { name: options[0], exact: true })).toBeVisible();
      await expect(guidance.getByRole("button", { name: options[1], exact: true })).toBeVisible();
      await checkLayout(guidance);
      if (style === "Firm") await page.screenshot({ path: test.info().outputPath("guidance.png") });
    }
    await expect(page.locator("select")).toHaveCount(0);
    const write = guidance.getByRole("button", { name: "Write my follow-up" });
    await expect(write).toHaveCSS("border-radius", "9999px");
    await openDraft(guidance.getByRole("button", { name: choices.Brief[1] }), "0");

    await page.getByRole("button", { name: "View sent email" }).click();
    const conversation = page.getByRole("dialog", { name: "Conversation" });
    const attachment = conversation.getByRole("button", { name: "Download Pricing-sheet.txt" });
    await expect(attachment).toBeVisible();
    await expect(conversation.getByRole("heading", { name: "Pricing for the launch" })).toBeVisible();
    await checkFit(conversation);
    // The newest email is open already; an earlier one opens beside it.
    await conversation.getByRole("button", { name: /Sam.*The email this came from/ }).click();
    await expect(conversation.getByText("To me")).toBeVisible();
    await expect(attachment).toBeVisible();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Open tracked replies" }).click();
    await page.getByRole("button", { name: "Draft reply", exact: true }).first().click();
    await openDraft(page.getByRole("button", { name: trackedOptions[0] }), "source-a");
    expect(drafts).toEqual(["0", "source-a"]);
    expect(errors).toEqual([]);
  });
}
