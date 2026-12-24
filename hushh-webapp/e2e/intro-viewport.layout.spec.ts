import { expect, test, type Locator } from "@playwright/test";

async function expectProductFont(locator: Locator) {
  const expected = await locator.evaluate((element) =>
    getComputedStyle(element).getPropertyValue("--font-family-product").trim(),
  );
  expect(expected).not.toBe("");
  await expect.poll(() => locator.evaluate((element) =>
    getComputedStyle(element).fontFamily.split(",")[0]?.trim(),
  )).toBe(expected.split(",")[0]?.trim());
}

// Exercise the actual public entry route, including its scroll-root ancestors.
const viewports = [
  { width: 402, height: 874, top: 62, bottom: 34 },
  { width: 393, height: 852, top: 59, bottom: 34 },
  { width: 375, height: 667, top: 20, bottom: 0 },
  { width: 320, height: 568, top: 20, bottom: 0 },
  { width: 390, height: 664, top: 0, bottom: 0 }, // browser bars expanded
  { width: 852, height: 393, top: 0, bottom: 21 },
  { width: 1024, height: 768, top: 24, bottom: 20 },
  { width: 768, height: 874, top: 24, bottom: 34 },
  { width: 1440, height: 900, top: 0, bottom: 0 },
];

for (const dark of [false, true]) {
  for (const viewport of viewports) {
    test(`welcome and four stories ${dark ? "dark" : "light"} ${viewport.width}x${viewport.height} fit`, async ({ page }, testInfo) => {
      await page.setViewportSize(viewport);
      await page.addInitScript((theme) => localStorage.setItem("theme", theme), dark ? "dark" : "light");
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.goto("/?invite=one");
      const preview = page.getByTestId("guest-preview");
      // The real route can compile its public-entry chunk on a cold dev server.
      await expect(preview).toBeVisible({ timeout: 30000 });
      await page.addStyleTag({ content: `:root { --app-safe-area-top-effective: ${viewport.top}px !important; --app-safe-area-bottom-effective: ${viewport.bottom}px !important; }` });
      await page.evaluate(() => document.fonts.ready);
      const storyTitles = [
        /One plans\s*your day\./,
        /One finds\s*your files\./,
        /One keeps\s*you in touch\./,
        /One always\s*asks\s*you first\./,
      ];
      for (let step = 1; step <= 5; step++) {
        await expect(preview).toHaveAttribute("data-preview-step", String(step));
        await expect(preview.locator("[data-agent-one-onboarding='true']")).toBeVisible();
        if (step === 1) {
          const heading = preview.locator("h1");
          await expect(heading).toHaveText(/Your\s*private\s*AI agent\s*for everyday life\./);
          await expect(heading).toHaveCSS("font-family", /Plus Jakarta Sans/);
          await expect(heading).toHaveCSS("font-weight", "700");
          if (viewport.width === 393 || viewport.width === 1440) {
            const size = await heading.evaluate((element) => parseFloat(getComputedStyle(element).fontSize));
            expect(size).toBeCloseTo(viewport.width === 393 ? 26 : 36, 0);
          }
        } else {
          await expect(preview.locator("h1[data-intro-v2-active-heading='true']")).toHaveText(storyTitles[step - 2]);
        }
        const cta = preview.getByRole("button", {
          name: step === 1 ? "Create your One" : step === 5 ? "Get started" : "Next",
          exact: true,
        });
        const result = await preview.evaluate((element) => {
          const root = document.querySelector<HTMLElement>("[data-app-scroll-root]")!;
          return { x: root.scrollWidth - root.clientWidth, y: root.scrollHeight - root.clientHeight, top: element.getBoundingClientRect().top };
        });
        expect(result.x).toBeLessThanOrEqual(1);
        if (viewport.width <= 430 && viewport.height >= 664) expect(result.y).toBeLessThanOrEqual(1);
        await expect(cta).toBeVisible();
        await cta.scrollIntoViewIfNeeded();
        await expect(cta).toBeInViewport();
        await page.screenshot({ path: testInfo.outputPath(`intro-${step}.png`) });
        if (step < 5) await cta.click();
      }
    });
  }
}

for (const theme of ["light", "dark"]) {
  for (const viewport of [{ width: 320, height: 568 }, { width: 400, height: 788 }, { width: 402, height: 874 }, { width: 800, height: 700 }, { width: 1440, height: 900 }]) {
    test(`sign-in ${theme} ${viewport.width}x${viewport.height}`, async ({ page }, testInfo) => {
      await page.setViewportSize(viewport);
      await page.addInitScript(value => localStorage.setItem("theme", value), theme);
      await page.goto("/login");
      const screen = page.getByTestId("auth-step-primary");
      await expect(screen).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      await expect(screen).toHaveCSS("background-color", "rgb(255, 255, 255)");

      const illustration = screen.locator("[data-auth-illustration]");
      const mascot = illustration.locator("[data-welcome-mascot]");
      await expect(illustration).toBeVisible();
      await expect(mascot).toBeVisible();
      await expect(mascot).toHaveAttribute("src", /one-mascot\.png/);
      await expect.poll(() => mascot.evaluate((image) => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);

      const form = screen.locator("[data-auth-content-block]");
      const artBox = await illustration.boundingBox();
      const formBox = await form.boundingBox();
      expect(artBox && formBox).toBeTruthy();
      if (!artBox || !formBox) return;
      if (viewport.width >= 800) {
        expect(artBox.x + artBox.width).toBeLessThanOrEqual(formBox.x + 8);
        expect(artBox.width).toBeLessThanOrEqual(500);
        expect(formBox.width).toBeLessThanOrEqual(430);
      } else {
        expect(artBox.y + artBox.height).toBeLessThanOrEqual(formBox.y + 8);
        expect(artBox.x).toBeGreaterThanOrEqual(-1);
        expect(artBox.x + artBox.width).toBeLessThanOrEqual(viewport.width + 1);
      }

      const heading = screen.getByRole("heading", { name: "Welcome to One" });
      await expect(heading).toHaveCSS("font-size", "30px");
      await expect(heading).toHaveCSS("font-weight", "600");
      await expect(heading).toHaveCSS("line-height", "36px");
      await expectProductFont(heading);
      for (const provider of ["Apple", "Google"]) {
        const button = screen.getByRole("button", { name: `Continue with ${provider}`, exact: true });
        await expect(button).toBeVisible();
        await expect(button).toHaveCSS("border-top-width", "1px");
        await expect(button).toHaveCSS("border-top-style", "solid");
        await expectProductFont(button);
        expect((await button.boundingBox())?.height).toBeGreaterThanOrEqual(52);
      }
      const footer = screen.locator("[data-auth-supporting-content]");
      await expect(footer.locator("p")).toHaveCSS("font-size", "13px");
      await expect(footer.locator("p")).toHaveCSS("line-height", "18px");
      await expectProductFont(footer.locator("p"));
      if (viewport.width === 400) {
        await expect(footer).toBeInViewport();
        expect(await screen.evaluate((element) => element.scrollHeight - element.clientHeight)).toBeLessThanOrEqual(1);
      }
      await footer.scrollIntoViewIfNeeded();
      await expect(footer).toBeInViewport();
      if (viewport.width === 320) {
        // Compact layouts may fit without scrolling. Both legal links must
        // be reachable and unobscured, including when the footer overflows.
        for (const name of ["Terms", "Privacy Policy"]) {
          const link = footer.getByRole("link", { name, exact: true });
          await link.scrollIntoViewIfNeeded();
          await link.click({ trial: true });
          await expect(link).toBeInViewport({ ratio: 1 });
        }
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
      await page.screenshot({ path: testInfo.outputPath("sign-in.png") });
    });
  }
}

test("sign-in keeps provider choices without redundant account toggles", async ({ page }) => {
  await page.setViewportSize({ width: 402, height: 874 });
  await page.goto("/login");
  const screen = page.getByTestId("auth-step-primary");
  await expect(screen.getByRole("button", { name: "Already have an account? Sign in" })).toHaveCount(0);
  await expect(screen.getByRole("button", { name: "New to One? Get started" })).toHaveCount(0);
  await expect(screen.getByRole("checkbox", { name: "Find people I know" })).toHaveCount(0);
  await expect(screen.getByRole("button", { name: "Continue with Apple" })).toBeVisible();
  await expect(screen.getByRole("button", { name: "Continue with Google" })).toBeVisible();
  await expect(screen.getByRole("button", { name: "Go back" })).toBeVisible();
});

// Terms and Privacy on sign-in are plain links to the full pages, in the same
// tab, never an in-app popup. Back returns to sign-in.
test("sign-in Terms and Privacy open their full pages, not a popup", async ({ page }) => {
  await page.setViewportSize({ width: 402, height: 874 });
  await page.goto("/login");
  const footer = page.getByTestId("auth-step-primary").locator("[data-auth-supporting-content]");

  const terms = footer.getByRole("link", { name: "Terms", exact: true });
  const privacy = footer.getByRole("link", { name: "Privacy Policy", exact: true });
  await expect(terms).toHaveAttribute("href", "/terms");
  await expect(privacy).toHaveAttribute("href", "/privacy");
  await expect(terms).not.toHaveAttribute("target", /.+/);
  await expect(terms).toHaveCSS("font-size", "13px");
  await expect(footer.getByRole("button")).toHaveCount(0);

  await terms.click();
  await expect(page).toHaveURL(/\/terms\/?$/);
  await expect(page.getByTestId("legal-terms-page")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await page.goBack();
  await expect(page).toHaveURL(/\/login\/?$/);
  await page
    .getByTestId("auth-step-primary")
    .locator("[data-auth-supporting-content]")
    .getByRole("link", { name: "Privacy Policy", exact: true })
    .click();
  await expect(page).toHaveURL(/\/privacy\/?$/);
  await expect(page.getByTestId("legal-privacy-page")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

for (const viewport of [
  { width: 390, height: 844 },
  { width: 360, height: 740 },
  { width: 1440, height: 900 },
]) {
  test(`welcome keyboard hit targets stay clipped to their caps ${viewport.width}x${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/?invite=one");
    const intro = page.locator("[data-agent-one-intro='true']");
    await expect(intro).toBeVisible({ timeout: 30000 });
    await page.evaluate(() => document.fonts.ready);

    const failures = await page.evaluate(() => {
      const main = document.querySelector<HTMLButtonElement>("[data-agent-one-onboarding] button[class*='main']");
      if (!main) return ["missing Create your One button"];
      const mainRect = main.getBoundingClientRect();
      const out: string[] = [];
      for (const name of ["Research", "Blog", "Developers"]) {
        const link = [...document.querySelectorAll<HTMLAnchorElement>("[data-agent-one-intro] nav a")]
          .find((el) => el.textContent?.trim() === name);
        const face = link?.querySelector<SVGPathElement>("path[class*='face']");
        if (!link || !face) {
          out.push(`missing ${name} cap path`);
          continue;
        }
        const rect = face.getBoundingClientRect();
        const ix0 = Math.max(mainRect.left, rect.left);
        const ix1 = Math.min(mainRect.right, rect.right);
        const iy0 = Math.max(mainRect.top, rect.top);
        const iy1 = Math.min(mainRect.bottom, rect.bottom);
        if (ix1 > ix0 && iy1 > iy0) {
          const midY = (iy0 + iy1) / 2;
          const svg = face.ownerSVGElement;
          const ctm = svg?.getScreenCTM()?.inverse();
          const candidates: Array<[number, number]> = [
            [ix0 + 2, midY],
            [ix1 - 2, midY],
            [(ix0 + ix1) / 2, iy0 + 2],
            [(ix0 + ix1) / 2, iy1 - 2],
          ];
          for (const [x, y] of candidates) {
            const hit = document.elementFromPoint(x, y)?.closest("button, a");
            const hitName = hit?.getAttribute("aria-label") || hit?.textContent?.trim() || null;
            let inFace = false;
            if (svg && ctm) {
              const pt = svg.createSVGPoint();
              pt.x = x;
              pt.y = y;
              inFace = face.isPointInFill(pt.matrixTransform(ctm));
            }
            if (inFace && hitName !== name) {
              out.push(`${name} cap edge at (${Math.round(x)},${Math.round(y)}) hit ${hitName}`);
            } else if (!inFace && hit === main) {
              out.push(`${name} non-cap overlap at (${Math.round(x)},${Math.round(y)}) hit Create your One`);
            }
          }
        }
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const centerHit = document.elementFromPoint(cx, cy)?.closest("button, a");
        if (centerHit !== link) out.push(`${name} center missed link`);
      }
      const mainFace = main.querySelector<SVGPathElement>("path[class*='face']")?.getBoundingClientRect();
      if (mainFace) {
        const centerHit = document.elementFromPoint(mainFace.left + mainFace.width / 2, mainFace.top + mainFace.height / 2)?.closest("button, a");
        if (centerHit !== main) out.push("Create your One center missed button");
      }
      return out;
    });
    expect(failures).toEqual([]);
  });
}
