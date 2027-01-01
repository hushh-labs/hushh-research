// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import type { Page } from "@playwright/test";

import { openedApp } from "./app";
import type { Metric } from "./test";

/** How long the newest opening took, from starting the program until the first screen was drawn. */
export async function reportStart(page: Page, metric: Metric, kind: string) {
  const drawn = await page.evaluate(
    () =>
      new Promise<{ first: number; whole: number }>((resolve) => {
        new PerformanceObserver((list) => {
          const first = performance.getEntriesByName("first-contentful-paint")[0].startTime;
          const whole = list.getEntries().at(-1)!.startTime;
          resolve({ first: performance.timeOrigin + first, whole: performance.timeOrigin + whole });
        }).observe({ type: "largest-contentful-paint", buffered: true });
      }),
  );
  const { openedAt } = openedApp();
  metric(`${kind}: something on screen`, drawn.first - openedAt, "ms");
  metric(`${kind}: main content on screen`, drawn.whole - openedAt, "ms");
}
