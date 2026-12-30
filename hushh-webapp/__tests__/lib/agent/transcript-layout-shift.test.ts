// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { isTranscriptLayoutShift, type ScrollSample } from "@/lib/agent/transcript-layout-shift";
import {
  followKaiBottomChromeLayoutShift, getKaiBottomChromeProgress, onScroll, resetKaiBottomChromeVisibility,
} from "@/lib/navigation/finance-bottom-chrome-visibility";

const at = (scrollTop: number, maxScrollTop: number): ScrollSample => ({ scrollTop, maxScrollTop });

describe("rows above changing height while the reader scrolls up", () => {
  beforeEach(resetKaiBottomChromeVisibility);
  afterEach(resetKaiBottomChromeVisibility);

  it("tells a layout change from a gesture", () => {
    // Earlier messages arrive above, with and without the finger still pulling up.
    expect(isTranscriptLayoutShift(at(120, 2000), at(3040, 5000))).toBe(true);
    expect(isTranscriptLayoutShift(at(120, 2000), at(3120, 5000))).toBe(true);
    // Plain scrolling, both ways.
    expect(isTranscriptLayoutShift(at(900, 2000), at(860, 2000))).toBe(false);
    expect(isTranscriptLayoutShift(at(900, 2000), at(940, 2000))).toBe(false);
    // A reply grows at the end while the reader follows it, or scrolls up through it.
    expect(isTranscriptLayoutShift(at(2000, 2000), at(2040, 2040))).toBe(false);
    expect(isTranscriptLayoutShift(at(900, 2000), at(860, 2040))).toBe(false);
    expect(isTranscriptLayoutShift(null, at(10, 10))).toBe(false);
  });

  it("keeps the bottom bar still through a fast scroll up with a page loading in", () => {
    const samples = [at(2000, 2400), at(2400, 2400), at(1500, 2400), at(700, 2400), at(120, 2400),
      at(3060, 5400), at(2900, 5400), at(3110, 5690), at(2800, 5690)];
    let previous: ScrollSample | null = null;
    const shown: number[] = [];
    for (const sample of samples) {
      if (isTranscriptLayoutShift(previous, sample)) followKaiBottomChromeLayoutShift(sample.scrollTop, sample.maxScrollTop);
      else onScroll(sample.scrollTop, sample.maxScrollTop);
      previous = sample;
      shown.push(getKaiBottomChromeProgress());
    }
    expect(shown.slice(0, 2)).toEqual([0, 1]);
    // Once scrolling up has brought it back, no later frame may push it away.
    expect(shown.slice(2)).toEqual(samples.slice(2).map(() => 0));
  });
});
