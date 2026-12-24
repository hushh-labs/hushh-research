import { describe, expect, it } from "vitest";
import {
  classifySwipeReplyIntent,
  computeSwipeReplyOffset,
  SWIPE_REPLY_MAX_OFFSET_PX,
  SWIPE_REPLY_THRESHOLD_PX,
} from "@/lib/direct-messages/use-swipe-to-reply";

describe("use-swipe-to-reply gesture math", () => {
  it("tracks 1:1 up to threshold and clamps with rubber-band resistance beyond it", () => {
    expect(computeSwipeReplyOffset(-20)).toBe(0);
    expect(computeSwipeReplyOffset(0)).toBe(0);
    expect(computeSwipeReplyOffset(24)).toBe(24);
    expect(computeSwipeReplyOffset(SWIPE_REPLY_THRESHOLD_PX)).toBe(SWIPE_REPLY_THRESHOLD_PX);
    const pastThreshold = computeSwipeReplyOffset(SWIPE_REPLY_THRESHOLD_PX + 20);
    expect(pastThreshold).toBeGreaterThan(SWIPE_REPLY_THRESHOLD_PX);
    expect(pastThreshold).toBeLessThan(SWIPE_REPLY_THRESHOLD_PX + 20);
    expect(computeSwipeReplyOffset(300)).toBe(SWIPE_REPLY_MAX_OFFSET_PX);
  });

  it("commits only on a tight right-horizontal cone and yields to vertical scrolling", () => {
    expect(classifySwipeReplyIntent(6, 2)).toBe("pending");
    expect(classifySwipeReplyIntent(24, 4)).toBe("horizontal");
    expect(classifySwipeReplyIntent(14, 16)).toBe("vertical");
    expect(classifySwipeReplyIntent(4, 18)).toBe("vertical");
    expect(classifySwipeReplyIntent(-16, 2)).toBe("vertical");
  });
});
