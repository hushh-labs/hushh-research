import { describe, expect, it } from "vitest";

import {
  LIVE_SHARE_CARD_CLASSNAME,
  LIVE_SHARE_CLOCK_CLASSNAME,
  LIVE_SHARE_FOOTER_ROW_CLASSNAME,
  LIVE_SHARE_PRIMARY_ACTION_CLASSNAME,
  LIVE_SHARE_SECONDARY_ACTION_CLASSNAME,
} from "@/components/one-location/redesign/live-share-card-layout";

describe("live-share-card-layout contracts", () => {
  it("sizes paired footer actions to equal-width grid tracks at >=360px and stacks below", () => {
    expect(LIVE_SHARE_FOOTER_ROW_CLASSNAME).toContain("grid");
    expect(LIVE_SHARE_FOOTER_ROW_CLASSNAME).toContain("grid-cols-1");
    expect(LIVE_SHARE_FOOTER_ROW_CLASSNAME).toContain("min-[360px]:inline-grid");
    expect(LIVE_SHARE_FOOTER_ROW_CLASSNAME).toContain("min-[360px]:grid-flow-col");
    expect(LIVE_SHARE_FOOTER_ROW_CLASSNAME).toContain("min-[360px]:auto-cols-fr");
  });

  it("fills each footer button across its matched grid track", () => {
    expect(LIVE_SHARE_PRIMARY_ACTION_CLASSNAME.split(/\s+/)).toContain("w-full");
    expect(LIVE_SHARE_SECONDARY_ACTION_CLASSNAME.split(/\s+/)).toContain("w-full");
  });

  it("keeps overflow clipping on the card and tabular numerals on the countdown", () => {
    expect(LIVE_SHARE_CARD_CLASSNAME).toContain("!overflow-hidden");
    expect(LIVE_SHARE_CLOCK_CLASSNAME).toContain("tabular-nums");
  });
});
