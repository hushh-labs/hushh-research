import { expect, test, type Locator, type Page } from "@playwright/test";

// Real route + scroll root: guard the old double-reserved chrome regression,
// guest-only exploration, and the invitation handoff. No live invite redeemed.
const CODE = "SWDX-ENDP-B954";
const ROUTE = `/circle/join?code=${CODE}`;
const STORY_TITLES = [
  "Big plans.Less busywork.",
  "Find answers.Not more tabs.",
  "Your people.Right here.",
  "Your information.Your call.",
] as const;
const STORY_IDS = ["ask", "know", "connect", "control"] as const;
const VIEWPORTS = [
  { width: 320, height: 568 },
  { width: 360, height: 640 },
  { width: 375, height: 667 },
  { width: 390, height: 844, top: 59, bottom: 34 },
  { width: 430, height: 932 },
  { width: 390, height: 600 },
  { width: 768, height: 1024 },
];

test.beforeEach(async ({ page, baseURL }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  // This guest fixture has no email sign-in backend. Preserve all console checks.
  await page.route("**/api/auth/email/capabilities", route => route.fulfill({ json: { enabled: false } }));
  // Firebase checks public domain metadata even before sign-in. The QA build
  // uses a fixture API key; keep this guest-flow contract independent of Google.
  await page.route("https://www.googleapis.com/identitytoolkit/v3/relyingparty/getProjectConfig?*", (route) =>
    route.fulfill({
      json: { authorizedDomains: [new URL(baseURL || "http://localhost:3000").hostname] },
    }),
  );
  await page.route("**/api/one/location/circle-codes/public-preview", (route) =>
    route.fulfill({
      json: { circle: { name: "Family Circle", ownerDisplayName: "Alex" } },
    }),
  );
});

function storyCard(preview: Locator, index: number) {
  return preview.locator(`.ao-slide[data-story="${STORY_IDS[index - 1]}"]`);
}

async function advanceToFinalStory(preview: Locator) {
  await preview.getByRole("button", { name: "Create your One", exact: true }).click();
  for (let index = 1; index < STORY_TITLES.length; index++) {
    await expect(preview.locator("[data-intro-v2-card]:visible")).toHaveCount(1);
    await expect(storyCard(preview, index).locator("[data-intro-v2-title]")).toHaveText(STORY_TITLES[index - 1]);
    await preview.getByRole("button", { name: "Next", exact: true }).click();
  }
  await expect(preview).toHaveAttribute("data-preview-step", "5");
  await expect(preview.locator("[data-intro-v2-card]:visible")).toHaveCount(1);
  await expect(storyCard(preview, 4).locator("[data-intro-v2-title]")).toHaveText(STORY_TITLES[3]);
}

test("the public root stays reachable and preserves an explicit One invite through sign-in and Back", async ({ page }) => {
  // Cold WebKit must settle Firebase restoration before deciding guest entry.
  test.setTimeout(60000);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("guest-preview")).toHaveAttribute("data-preview-step", "1", { timeout: 30000 });
  await expect(page).toHaveURL((url) => url.pathname === "/" && !url.search);
  await page.goto("/?invite=one", { waitUntil: "domcontentloaded" });
  const preview = page.getByTestId("guest-preview");
  await expect(preview).toHaveAttribute("data-preview-step", "1");
  await preview.getByRole("button", { name: "Create your One", exact: true }).click();
  for (const [step, heading] of [
    [2, /One plans\s*your day\./],
    [3, /One finds\s*your files\./],
    [4, /One keeps\s*you in touch\./],
    [5, /One always\s*asks\s*you first\./],
  ] as const) {
    await expect(preview).toHaveAttribute("data-preview-step", String(step));
    await expect(preview.locator("h1[data-intro-v2-active-heading='true']")).toHaveText(heading);
    if (step < 5) {
      await preview.getByRole("button", { name: "Next", exact: true }).click();
    }
  }
  // Wait for the sign-in mount effect before testing the React Back handler.
  await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === "/api/auth/email/capabilities" && response.ok()),
    preview.getByRole("button", { name: "Get started", exact: true }).click(),
  ]);
  await expect(page).toHaveURL((url) => url.pathname === "/login" && url.searchParams.get("redirect") === "/?invite=one");
  await expect(page.getByTestId("auth-step-primary")).toBeVisible();
  await page.getByRole("button", { name: "Go back", exact: true }).click();
  await expect(page).toHaveURL((url) => url.pathname === "/" && url.searchParams.get("invite") === "one");
  await expect(preview).toBeVisible();
});

test("the desktop carousel reaches the invitation through one story at a time", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(ROUTE);
  const preview = page.getByTestId("guest-preview");
  await advanceToFinalStory(preview);
  const finalAction = preview.getByRole("button", { name: "Join this Circle", exact: true });
  await expect(finalAction).toBeEnabled();
  await finalAction.click();
  await expect(page).toHaveURL(
    (url) => url.pathname === "/login" && url.searchParams.get("redirect") === ROUTE,
    { timeout: 60_000 },
  );
});

function watchRuntime(page: Page) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (
      message.type() === "error" &&
      !/Viewport argument key .* not recognized/i.test(message.text())
    )
      errors.push(message.text());
  });
  return errors;
}

async function expectHittable(locator: Locator) {
  await expect(locator).toBeInViewport();
  expect(
    await locator.evaluate((element) => {
      const box = element.getBoundingClientRect();
      return element.contains(
        document.elementFromPoint(
          box.left + box.width / 2,
          box.top + box.height / 2,
        ),
      );
    }),
    "the action is covered by app chrome",
  ).toBe(true);
}

for (const viewport of VIEWPORTS) {
  test(`welcome and four stories fit ${viewport.width}x${viewport.height} without dead scroll`, async ({
    page,
  }) => {
    const errors = watchRuntime(page);
    await page.setViewportSize(viewport);
    await page.goto(ROUTE);
    const preview = page.getByTestId("guest-preview");
    await expect(preview).toBeVisible();
    const top = "top" in viewport ? viewport.top : 0;
    const bottom = "bottom" in viewport ? viewport.bottom : 0;
    await page.addStyleTag({
      content: `:root { --app-safe-area-top-effective: ${top}px !important; --app-safe-area-bottom-effective: ${bottom}px !important; }`,
    });
    await page.evaluate(() => document.fonts.ready);
    for (let step = 1; step <= 5; step++) {
      await expect(preview).toHaveAttribute("data-preview-step", String(step));
      const title = step === 1
        ? preview.getByRole("heading", { level: 1 })
        : storyCard(preview, step - 1).locator("[data-intro-v2-title]");
      await expect(title).toBeVisible();
      if (step > 1) await expect(title).toHaveText(STORY_TITLES[step - 2]);
      const measurements = await title.evaluate((heading) => {
        const root = document.querySelector<HTMLElement>(
          '[data-app-scroll-root="true"]',
        )!;
        return {
          x: document.documentElement.scrollWidth - window.innerWidth,
          y: root.scrollHeight - root.clientHeight,
          titleWidth: heading.scrollWidth - heading.clientWidth,
          ellipsis: getComputedStyle(heading).textOverflow,
        };
      });
      expect(measurements.x).toBeLessThanOrEqual(1);
      if (viewport.height >= 640) expect(measurements.y).toBeLessThanOrEqual(1);
      expect(measurements.titleWidth).toBeLessThanOrEqual(1);
      expect(measurements.ellipsis).not.toBe("ellipsis");
      const cta = step === 1
        ? preview.getByRole("button", { name: "Create your One", exact: true })
        : preview.getByRole("button", {
            name: step === 5 ? "Join this Circle" : "Next",
            exact: true,
          });
      await expect(cta).toBeEnabled();
      const bounds = (await cta.boundingBox())!;
      expect(bounds.height).toBeGreaterThanOrEqual(44);
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(
        viewport.height - bottom,
      );
      await expectHittable(cta);
      if (step === 5) await expectHittable(cta);
      else await expect(preview.getByRole("button", { name: "Join this Circle", exact: true })).toHaveCount(0);
      await expect(page).toHaveURL(
        (url) =>
          url.pathname === "/circle/join" &&
          url.searchParams.get("code") === CODE,
      );
      if (step < 5) await cta.click();
    }
    await expect(
      preview.getByRole("heading", { name: "Family Circle", exact: true }),
    ).toBeVisible();
    expect(errors).toEqual([]);
  });
}

test("the account action preserves the invite through sign-in and cancellation", async ({
  page,
}) => {
  await page.goto(ROUTE);
  const preview = page.getByTestId("guest-preview");
  await advanceToFinalStory(preview);
  // Wait for the sign-in mount effect before testing the React Back handler.
  await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === "/api/auth/email/capabilities" && response.ok()),
    preview.getByRole("button", { name: "Join this Circle", exact: true }).click(),
  ]);
  await page.waitForURL(
    (url) =>
      url.pathname === "/login" && url.searchParams.get("redirect") === ROUTE,
  );
  await page.getByRole("button", { name: "Go back", exact: true }).click();
  await page.waitForURL(
    (url) =>
      url.pathname === "/circle/join" && url.searchParams.get("code") === CODE,
  );
  await expect(preview).toBeVisible();
});

test("Skip preserves the invitation and opens sign-in without claiming membership", async ({ page }) => {
  let claims = 0;
  await page.route("**/api/one/location/circle-invites/*/claim", (route) => {
    claims++;
    return route.fulfill({ status: 403, json: {} });
  });
  await page.goto(ROUTE);
  const preview = page.getByTestId("guest-preview");
  await preview.getByRole("button", { name: "Create your One", exact: true }).click();
  await expect(preview).toHaveAttribute("data-preview-step", "2");
  await preview.getByRole("button", { name: "Skip", exact: true }).click();
  await expect(page).toHaveURL((url) => url.pathname === "/login" && url.searchParams.get("redirect") === ROUTE);
  expect(claims).toBe(0);
});

for (const { name, destination } of [
  {
    name: "native token landing",
    destination: "/circle/join?invite=browser_fixture_token",
  },
  {
    name: "shared One invite link",
    destination: "/one/location/invite/browser_fixture_token",
  },
]) {
  test(`the ${name} retains the invitation through all five screens and login`, async ({ page }) => {
    // Cold WebKit waits for Firebase restoration and the streamed One layout.
    test.setTimeout(60000);
    const errors = watchRuntime(page);
    let claims = 0;
    await page.route("**/api/one/location/circle-invites/browser_fixture_token", (route) => route.fulfill({
      json: { invite: { id: "fixture", ownerLabel: "Alex", status: "active", durationHours: 24 } },
    }));
    await page.route("**/api/one/location/circle-invites/*/claim", (route) => {
      claims++;
      return route.fulfill({ status: 403, json: {} });
    });
    const response = await page.goto(destination);
    expect(response?.status()).toBe(200);
    const preview = page.getByTestId("guest-preview");
    await expect(preview).toHaveAttribute("data-preview-step", "1", { timeout: 30000 });
    await advanceToFinalStory(preview);
    await expect(preview.getByRole("button", { name: "Accept invitation", exact: true })).toBeEnabled();
    await expect(preview.getByText("Invited by Alex")).toBeVisible();
    // Wait for the sign-in mount effect before testing the React Back handler.
    await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === "/api/auth/email/capabilities" && response.ok()),
      preview.getByRole("button", { name: "Accept invitation" }).click(),
    ]);
    await page.waitForURL((url) => url.pathname === "/login" && url.searchParams.get("redirect") === destination);
    await expect(page.getByTestId("auth-step-primary")).toBeVisible();
    await page.getByRole("button", { name: "Go back", exact: true }).click();
    await expect(page).toHaveURL((url) => `${url.pathname}${url.search}` === destination);
    await expect(preview).toHaveAttribute("data-preview-step", "1");
    expect(claims).toBe(0);
    expect(errors).toEqual([]);
  });
}

test("large text and long invite names remain readable with reachable actions", async ({
  page,
}) => {
  const longName = "Our family and friends across every part of the world";
  await page.route("**/api/one/location/circle-codes/public-preview", (route) =>
    route.fulfill({
      json: {
        circle: { name: longName, ownerDisplayName: "Alexandra Elizabeth" },
      },
    }),
  );
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto(ROUTE);
  const preview = page.getByTestId("guest-preview");
  await advanceToFinalStory(preview);
  await page.addStyleTag({ content: "html { font-size: 32px !important; }" });
  const title = preview.getByRole("heading", { name: longName, exact: true });
  await expect(title).toBeVisible();
  expect(
    await title.evaluate((el) => ({
      clipped: el.scrollWidth > el.clientWidth + 1,
      ellipsis: getComputedStyle(el).textOverflow,
    })),
  ).toEqual({ clipped: false, ellipsis: "clip" });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    ),
  ).toBeLessThanOrEqual(1);
  const cta = preview.getByRole("button", {
    name: "Join this Circle",
    exact: true,
  });
  // At 200% text, accessible scrolling takes precedence over viewport fitting.
  await cta.scrollIntoViewIfNeeded();
  await expectHittable(cta);
});
