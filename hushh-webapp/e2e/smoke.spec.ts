import { test, expect } from "@playwright/test";

/**
 * Smoke Tests
 * ===========
 *
 * Minimal end-to-end tests that verify the application boots correctly
 * and critical pages render without errors.
 *
 * These tests run against the unauthenticated (public) surfaces of Kai
 * and should pass without any backend services running.
 */

test.describe("Application Boot", () => {
  test("landing page loads without crash", async ({ page }) => {
    const response = await page.goto("/");
    expect(response?.status()).toBeLessThan(500);
  });

  test("landing page renders onboarding content", async ({ page }) => {
    await page.goto("/");
    await expect(
      page.getByRole("heading", {
        name: "Your private AI agent for everyday life.",
      }),
    ).toBeVisible({
      timeout: 15_000,
    });
    await expect(
      page.getByRole("button", { name: "Create your One", exact: true }),
    ).toBeVisible();
  });

  test("no console errors on landing page", async ({ page, browserName }) => {
    const errors: Array<{ text: string; url: string }> = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        errors.push({ text: msg.text(), url: msg.location().url });
      }
    });
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await expect(
      page.getByRole("button", { name: "Create your One", exact: true }),
    ).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(2000);
    // Filter out known non-critical errors (e.g., Firebase init without config).
    // WebKit logs `interactive-widget` at error level even though mobile Chromium needs it in layout.tsx.
    const isFirebaseAuthIframeLoadError = (text: string, url: string) => {
      if (!text.startsWith("Failed to load resource:")) return false;
      try {
        return new URL(url).pathname === "/__/auth/iframe";
      } catch {
        return false;
      }
    };
    const criticalErrors = errors.filter(
      ({ text, url }) =>
        !text.includes("Firebase") &&
        !text.includes("analytics") &&
        !text.includes("__NEXT") &&
        !isFirebaseAuthIframeLoadError(text, url) &&
        !(
          browserName === "webkit" &&
          text.includes('Viewport argument key "interactive-widget" not recognized')
        ),
    );
    expect(criticalErrors).toHaveLength(0);
  });
});

test.describe("Login Page", () => {
  test("login page loads", async ({ page }) => {
    const response = await page.goto("/login");
    expect(response?.status()).toBeLessThan(500);
  });

  test("login page renders auth step", async ({ page }) => {
    await page.goto("/login");
    await expect(
      page.getByRole("heading", { name: /Welcome to One/i }),
    ).toBeVisible({ timeout: 15_000 });
    await expect(
      page.getByRole("button", { name: /Continue with Google/i }),
    ).toBeVisible();
  });

  test("login page supports redirect parameter", async ({ page }) => {
    await page.goto("/login?redirect=/portfolio");
    // Page should load without errors even with redirect param
    await expect(
      page.getByRole("heading", { name: /Welcome to One/i }),
    ).toBeVisible({ timeout: 15_000 });
  });
});

test.describe("404 Handling", () => {
  test("unknown route renders not-found page", async ({ page }) => {
    const response = await page.goto("/this-page-does-not-exist-12345");
    // Next.js returns 200 for client-side not-found pages, or 404
    expect(response?.status()).toBeLessThan(500);
  });
});
