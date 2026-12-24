// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
/** @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  getKaiBottomChromeProgress,
  onScroll,
  resetKaiBottomChromeVisibility,
} from "@/lib/navigation/finance-bottom-chrome-visibility";

describe("iOS WKWebView elastic overscroll clamping", () => {
  beforeEach(() => {
    resetKaiBottomChromeVisibility();
  });

  afterEach(() => {
    resetKaiBottomChromeVisibility();
  });

  it("ignores bottom rubber-band bounce rebounds so hidden chrome stays hidden", () => {
    const maxScroll = 1200;
    onScroll(0, maxScroll);
    onScroll(400, maxScroll);
    expect(getKaiBottomChromeProgress()).toBe(1);

    // Overshoot past bottom of transcript (1200 -> 1278) and rebound (1278 -> 1200).
    onScroll(1200, maxScroll);
    onScroll(1278, maxScroll);
    onScroll(1240, maxScroll);
    onScroll(1200, maxScroll);
    expect(getKaiBottomChromeProgress()).toBe(1);

    // Real upward reader scroll (1200 -> 1080) still reveals chrome smoothly.
    onScroll(1080, maxScroll);
    expect(getKaiBottomChromeProgress()).toBe(0);
  });

  it("pins chrome visible when content is shorter than the scrollable range guard", () => {
    onScroll(0, 24);
    onScroll(24, 24);
    onScroll(40, 24);
    expect(getKaiBottomChromeProgress()).toBe(0);
  });
});
