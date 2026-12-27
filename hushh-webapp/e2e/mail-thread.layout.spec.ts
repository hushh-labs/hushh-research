import { expect, type Page, test } from "@playwright/test";

import { buildMailWorkspaceFixture } from "./fixtures/build-mail-workspace";
import { awaitProductFont } from "./fixtures/product-font";

let fixture: Awaited<ReturnType<typeof buildMailWorkspaceFixture>>;

test.beforeAll(async () => { fixture = await buildMailWorkspaceFixture(true, { entry: "e2e/fixtures/mail-thread.tsx" }); });
test.afterAll(() => fixture?.dispose());

/** The view alone on a page, in the font the app ships. */
async function open(page: Page, width: number, theme: string, query: string) {
  await page.setViewportSize({ width, height: 844 });
  await page.route("http://localhost/fixture.js", (route) =>
    route.fulfill({ contentType: "application/javascript; charset=utf-8", body: fixture.script }));
  await page.route("http://localhost/mail-thread*", (route) => route.fulfill({
    contentType: "text/html; charset=utf-8",
    body: `<!doctype html><html class="${theme}"><head><meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <style>${fixture.css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
  }));
  await page.goto(`http://localhost/mail-thread?${query}`);
  await awaitProductFont(page);
}

for (const [width, theme] of [[360, "light"], [390, "light"], [390, "dark"], [768, "light"], [1280, "light"], [1280, "dark"]] as const) {
  for (const state of ["one email", "short", "long", "loading", "failed"]) {
    test(`${state} conversation at ${width}px in ${theme}`, async ({ page }, testInfo) => {
      await open(page, width, theme, `state=${encodeURIComponent(state)}`);
      await expect(page.getByRole("heading", { name: "Lease terms for the second floor" })).toHaveCSS("font-size", "16px");
      if (state === "failed") await expect(page.getByRole("alert")).toBeVisible();
      if (state === "short") await page.getByRole("button", { name: /^Sam Rivera/ }).click();
      if (state === "long") {
        await page.screenshot({ path: testInfo.outputPath("folded.png") });
        await page.getByRole("button", { name: "11 earlier emails" }).click();
        // The files of an email are a list of their own.
        await expect(page.locator("li:not(li li)")).toHaveCount(15);
        await page.getByRole("button", { name: /^Daniel Okafor/ }).nth(1).click();
        await expect(page.getByText("To me").first()).toBeVisible();
      }
      if (state === "short" || state === "one email") {
        await page.getByRole("button", { name: "Show quoted text" }).click();
        await expect(page.getByText("Could you send the signed copy?")).toBeVisible();
      }
      await page.screenshot({ path: testInfo.outputPath("thread.png"), fullPage: true });
      expect(await page.evaluate(() => {
        const root = document.querySelector("[data-app-scroll-root]")!;
        return root.scrollWidth - root.clientWidth;
      })).toBeLessThanOrEqual(0);
      const heights = await page.getByRole("button").evaluateAll((all) => all.map((button) => (button as HTMLElement).offsetHeight));
      for (const height of heights) expect(height).toBeGreaterThanOrEqual(44);
    });
  }
}

/** Counts are what the Inbox row already says. Without one, the view keeps its place by scrolling. */
for (const width of [390, 1280]) {
  for (const [state, count] of [["one email", 1], ["short", 3], ["long", 15], ["one email", 0], ["short", 0], ["long", 0]] as const) {
    test(`the newest email stays where it is when a ${state} thread loads at ${width}px, ${count ? "count known" : "count not known"}`, async ({ page }) => {
      await open(page, width, "light", `held&state=${encodeURIComponent(state)}${count ? `&count=${count}` : ""}`);
      const newest = page.getByText("Daniel Okafor").last();
      await expect(page.getByRole("status")).toBeAttached();
      const before = (await newest.boundingBox())!.y;
      await page.evaluate(() => (window as unknown as { finishLoading: () => void }).finishLoading());
      await expect(page.getByText("The signed copy is attached.")).toBeVisible();
      expect(Math.abs((await newest.boundingBox())!.y - before)).toBeLessThanOrEqual(1);
      // A known count needs no scrolling: the space was there from the start.
      if (count) expect(await page.evaluate(() => document.querySelector("[data-app-scroll-root]")!.scrollTop)).toBe(0);
    });
  }
}

/** The frame is measured from outside, so each browser engine has to prove it. */
for (const [width, theme] of [[390, "light"], [390, "dark"], [1280, "light"]] as const) {
  test(`a formatted email is shown whole at ${width}px in ${theme}`, async ({ page }, testInfo) => {
    const outside: string[] = [];
    // Only what would leave the browser: a request the content policy stops never gets here.
    await page.route("https://img.fern.test/**", (route) => { outside.push(route.request().url()); return route.abort(); });
    await open(page, width, theme, "state=formatted");
    const frame = page.frameLocator('iframe[title="Email"]');
    await expect(frame.getByRole("link", { name: "See your card" })).toHaveCSS("background-color", "rgb(11, 92, 74)");
    await expect.poll(() => page.locator('iframe[title="Email"]').evaluate((element: HTMLIFrameElement) => {
      const root = element.contentDocument!.documentElement;
      return { tall: root.scrollHeight - element.clientHeight, wide: root.scrollWidth - element.clientWidth };
    })).toEqual({ tall: 0, wide: 0 });
    expect(await frame.locator("body").evaluate((body) => body.dataset.ran)).toBeUndefined();
    // Every picture came from the agent, and the frame grew with the tall one.
    await expect.poll(() => frame.locator("img").evaluateAll((all) => all.map((image) => (image as HTMLImageElement).naturalHeight))).toEqual([120, 400, 0]);
    // Backgrounds from its style sheets too, but none that no element uses.
    expect(await page.evaluate(() => (window as unknown as { askedFor: string[] }).askedFor.map((url) => url.split("/").pop())))
      .toEqual(["top.png?u=1", "tall.png", "gone.png", "hero(1).png", "page.png"]);
    await expect(frame.locator("body")).toHaveCSS("background-image", /^url\("data:image\/png/);
    await expect(frame.locator(".hero")).toHaveCSS("background-image", /^url\("data:image\/png/);
    await expect.poll(() => page.locator('iframe[title="Email"]').evaluate((element: HTMLIFrameElement) =>
      element.contentDocument!.documentElement.scrollHeight - element.clientHeight)).toBe(0);
    await page.screenshot({ path: testInfo.outputPath("formatted.png"), fullPage: true });
    expect(outside).toEqual([]);
  });
}

test("a formatted email keeps its size when its quoted history is shown and hidden", async ({ page }) => {
  await open(page, 390, "light", "state=formatted%20reply");
  const height = () => page.locator('iframe[title="Email"]').evaluate((element: HTMLIFrameElement) => element.offsetHeight);
  await expect.poll(height).toBeGreaterThan(300);
  const folded = await height();
  await page.getByRole("button", { name: "Show quoted text" }).click();
  await expect.poll(height).toBeGreaterThan(folded + 200);
  await page.getByRole("button", { name: "Hide quoted text" }).click();
  await expect.poll(height).toBe(folded);
});

test("an email sized by the window cannot make its frame grow", async ({ page }) => {
  await open(page, 390, "light", "state=sized%20by%20the%20window");
  await expect(page.frameLocator('iframe[title="Email"]').getByText("Hi")).toBeVisible();
  await page.waitForTimeout(500);
  expect(await page.locator('iframe[title="Email"]').evaluate((element: HTMLIFrameElement) => element.offsetHeight)).toBeLessThan(200);
});

test("an email written to break the view still shows its pictures and cannot fill the memory", async ({ page }) => {
  const errors: string[] = [];
  // A size settled one frame later is a notice in WebKit, not a fault.
  page.on("pageerror", (error) => { if (!error.message.startsWith("ResizeObserver loop")) errors.push(error.message); });
  await open(page, 390, "light", "state=hostile");
  const frame = page.frameLocator('iframe[title="Email"]');
  await expect.poll(() => frame.getByAltText("Fern Coffee").evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(600);
  expect(await frame.locator("div").evaluateAll((all) => all.filter((node) => (node as HTMLElement).style.backgroundImage.startsWith('url("data:')).length)).toBe(7);
  expect(errors).toEqual([]);
});
