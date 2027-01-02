import { expect, test } from "@playwright/test";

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
        const heading = preview.locator("h1");
        await expect(heading).toHaveCSS("font-family", /Plus Jakarta Sans/);
        if (step === 1) {
          await expect(heading).toHaveText(/Your\s*private\s*AI agent\s*for everyday life\./);
        } else {
          await expect(heading).toHaveText(storyTitles[step - 2]);
        }
        const cta = preview.getByRole("link", {
          name: step === 1 ? "Create your One" : step === 5 ? "Get started" : "Next",
          exact: true,
        });
        const overflowX = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        expect(overflowX).toBeLessThanOrEqual(1);
        await expect(cta).toBeVisible();
        await cta.scrollIntoViewIfNeeded();
        await expect(cta).toBeInViewport();
        // Short phones enlarge the lettering over the adjacent keycaps.
        if (step > 1 && viewport.width === 320) {
          await expect(preview.locator("[data-carousel-screen] a")).toHaveCount(step === 2 ? 6 : 7);
          for (const control of await preview.locator("[data-carousel-screen] a").all()) {
            await control.click({ trial: true, timeout: 3000 });
          }
        }
        await page.screenshot({ path: testInfo.outputPath(`intro-${step}.png`) });
        if (step < 5) {
          if (step === 1) await cta.click();
          else await cta.press("Enter");
          if (step > 1) {
            const activeKey = step === 4 ? "Get started" : "Next";
            await expect(preview.getByRole("link", { name: activeKey, exact: true })).toBeFocused();
          }
        }
      }
    });
  }
}

test("browser Back consumes each story and then leaves the welcome screen", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/login");
  await page.goto("/?invite=one");
  const preview = page.getByTestId("guest-preview");
  const key = (name: string) => preview.getByRole("link", { name, exact: true });
  await key("Create your One").click({ timeout: 30000 });
  await key("Screen 4 of 4").click();
  await expect(preview).toHaveAttribute("data-preview-step", "5");
  await page.goBack({ waitUntil: "commit" });
  await expect(preview).toHaveAttribute("data-preview-step", "2");
  await key("Next").click();
  await key("Back").click();
  await expect(preview).toHaveAttribute("data-preview-step", "2");
  await key("Next").click();
  await expect(preview).toHaveAttribute("data-preview-step", "3");
  await key("Next").click();
  await key("Next").click();
  await expect(preview).toHaveAttribute("data-preview-step", "5");
  for (const step of [4, 3, 2, 1]) {
    await page.goBack({ waitUntil: "commit" });
    await expect(preview).toHaveAttribute("data-preview-step", String(step));
  }
  await page.goBack({ waitUntil: "commit" });
  await expect(page).toHaveURL(/\/login\/?$/);
});

test("Back cancels Get started and a retry keeps the invite on the login route", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/?invite=one");
  const shell = page.getByTestId("guest-preview");
  const key = (name: string) => shell.getByRole("link", { name, exact: true });
  await key("Create your One").click({ timeout: 30000 });
  await key("Screen 4 of 4").click();
  for (const name of ["Get started", "Skip"]) {
    await expect(key(name)).toHaveAttribute("href", "/login?redirect=%2F%3Finvite%3Done");
  }
  await key("Get started").press("Enter");
  await key("Back").press("Enter");
  await expect(shell).toHaveAttribute("data-preview-step", "4");
  await key("Next").press("Enter");
  await key("Get started").press("Enter");
  await expect(page).toHaveURL((url) =>
    url.pathname === "/login" && url.searchParams.get("redirect") === "/?invite=one",
    { timeout: 30000 },
  );
});

for (const theme of ["light", "dark"]) {
  for (const viewport of [{ width: 320, height: 568 }, { width: 400, height: 788 }, { width: 402, height: 874 }, { width: 800, height: 700 }, { width: 1440, height: 900 }]) {
    test(`sign-in ${theme} ${viewport.width}x${viewport.height}`, async ({ page }, testInfo) => {
      await page.setViewportSize(viewport);
      await page.addInitScript(value => localStorage.setItem("theme", value), theme);
      await page.goto("/login");
      const screen = page.getByTestId("auth-step-primary");
      await expect(screen).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      await expect(screen).toHaveCSS("background-color", "rgb(250, 246, 240)");

      const heading = screen.getByRole("heading", { name: "Welcome to One" });
      await expect(heading).toHaveCSS("font-family", /Plus Jakarta Sans/);
      await expect(heading).toHaveCSS("font-weight", "700");

      for (const provider of ["Apple", "Google", "Microsoft"]) {
        const button = screen.getByRole("button", { name: `Continue with ${provider}`, exact: true });
        await expect(button).toBeVisible();
        await expect(button).toHaveCSS("font-family", /Plus Jakarta Sans/);
        expect((await button.boundingBox())?.height).toBeGreaterThanOrEqual(viewport.width < 390 ? 40 : 48);
      }

      const footer = screen.locator("[data-auth-supporting-content]");
      await expect(footer.locator("p")).toHaveCSS("font-family", /Plus Jakarta Sans/);
      await footer.scrollIntoViewIfNeeded();
      await expect(footer).toBeInViewport();
      if (viewport.width === 320) {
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
  { width: 600, height: 980 },
  { width: 1440, height: 900 },
]) {
  test(`welcome keyboard hit targets stay reachable ${viewport.width}x${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/?invite=one");
    const intro = page.locator("[data-agent-one-intro='true']");
    await expect(intro).toBeVisible({ timeout: 30000 });
    await page.evaluate(() => document.fonts.ready);

    const failures = await page.evaluate(() => {
      const main = document.querySelector<HTMLAnchorElement>("[data-agent-one-onboarding] a.key.main");
      if (!main) return ["missing Create your One link"];
      const out: string[] = [];
      for (const name of ["Research", "Blog", "Developers"]) {
        const link = [...document.querySelectorAll<HTMLAnchorElement>("[data-agent-one-intro] nav a")]
          .find((el) => el.textContent?.trim() === name);
        if (!link) {
          out.push(`missing ${name} link`);
          continue;
        }
        const rect = link.getBoundingClientRect();
        const centerHit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)?.closest("a, button");
        if (centerHit !== link) out.push(`${name} center missed link`);
      }
      const mainRect = main.getBoundingClientRect();
      const mainHit = document.elementFromPoint(mainRect.left + mainRect.width / 2, mainRect.top + mainRect.height / 2)?.closest("a, button");
      if (mainHit !== main) out.push("Create your One center missed link");
      return out;
    });
    expect(failures).toEqual([]);
  });
}

for (const viewport of [
  { width: 390, height: 844 },
  { width: 1440, height: 900 },
]) {
  test(`sign-in email field keeps full width and app styling ${viewport.width}x${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.route("**/api/auth/email/capabilities", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ enabled: true, microsoft: true }),
      }),
    );
    await page.route("**/api/auth/email/request", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          status: "accepted",
          challenge_id: "ch_layout_check_1234567890",
          destination: "u***@example.com",
          expires_at: new Date(Date.now() + 300_000).toISOString(),
          resend_at: Math.floor(Date.now() / 1000) + 60,
        }),
      }),
    );

    await page.goto("/login");
    const screen = page.getByTestId("auth-step-primary");
    const emailToggle = screen.getByRole("button", { name: "Continue with email", exact: true });
    await expect(emailToggle).toBeVisible();
    const formBox = await screen.locator(".form").boundingBox();
    const toggleBox = await emailToggle.boundingBox();
    expect(formBox).not.toBeNull();
    expect(toggleBox).not.toBeNull();
    expect(toggleBox!.width).toBeGreaterThanOrEqual(formBox!.width * 0.95);
    expect(toggleBox!.height).toBeGreaterThanOrEqual(48);

    await emailToggle.click();
    const emailInput = screen.locator("#email-sign-in-address");
    const sendBtn = screen.getByRole("button", { name: "Send sign-in code", exact: true });
    await expect(emailInput).toBeVisible();
    const inputBox = await emailInput.boundingBox();
    const sendBox = await sendBtn.boundingBox();
    expect(inputBox!.width).toBeGreaterThanOrEqual(formBox!.width * 0.95);
    expect(inputBox!.height).toBeGreaterThanOrEqual(48);
    expect(sendBox!.width).toBeGreaterThanOrEqual(formBox!.width * 0.95);
    expect(sendBox!.height).toBeGreaterThanOrEqual(48);
    expect(await sendBtn.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe("rgb(239, 239, 239)");

    await emailInput.fill("user@example.com");
    await sendBtn.click();
    const codeInput = screen.locator("#email-sign-in-code");
    await expect(codeInput).toBeVisible();
    const codeBox = await codeInput.boundingBox();
    expect(codeBox!.width).toBeGreaterThanOrEqual(formBox!.width * 0.95);
    expect(codeBox!.height).toBeGreaterThanOrEqual(48);
  });
}
