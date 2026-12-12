/** What the owner reads while the brief is built: the step in plain words, a count only when there is one. */

import { describe, expect, it } from "vitest";

import { briefStageLine } from "@/lib/mail/mail-overview-copy";

describe("the line shown while the brief loads", () => {
  it("is the usual checking line before any step is known and while connecting", () => {
    expect(briefStageLine(null)).toBe("Checking recent mail…");
    expect(briefStageLine({ stage: "connecting", messages: null })).toBe("Checking recent mail…");
  });

  it("says mail is being read", () => {
    expect(briefStageLine({ stage: "reading", messages: null })).toBe("Reading your recent mail…");
  });

  it("says how many messages are being assessed, with thousands separated", () => {
    expect(briefStageLine({ stage: "assessing", messages: 42 })).toBe("Working out what needs you across 42 messages…");
    expect(briefStageLine({ stage: "assessing", messages: 1200 })).toBe("Working out what needs you across 1,200 messages…");
  });

  it("makes no claim about a count it does not have", () => {
    expect(briefStageLine({ stage: "assessing", messages: null })).toBe("Working out what needs you…");
    expect(briefStageLine({ stage: "assessing", messages: 0 })).toBe("Working out what needs you…");
  });
});
