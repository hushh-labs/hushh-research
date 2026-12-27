import { describe, expect, it } from "vitest";

import { draftStageLine } from "@/components/gmail/mail-draft-wait";

describe("the line under a draft that is being written", () => {
  it("names only the stage the pod reported, never a guess", () => {
    expect(draftStageLine(undefined, false)).toBe("Preparing your draft…");
    expect(draftStageLine({ stage: "reading", again: false, text: "" }, false)).toBe("Reading the conversation…");
    expect(draftStageLine({ stage: "writing", again: false, text: "Hi" }, false)).toBe("Writing your reply…");
    expect(draftStageLine({ stage: "writing", again: true, text: "Hi" }, false)).toBe("Writing it again to fix a detail…");
    expect(draftStageLine({ stage: "reviewing", again: false, text: "Hi" }, false)).toBe("Checking the draft…");
    expect(draftStageLine({ stage: "ready", again: false, text: "Hi" }, false)).toBe("Ready");
  });

  it("says the mailbox check is out while it is, and says it alone when the draft is done first", () => {
    expect(draftStageLine({ stage: "writing", again: false, text: "" }, true)).toBe("Writing your reply… Checking your mailbox as well.");
    expect(draftStageLine({ stage: "ready", again: false, text: "Hi" }, true)).toBe("Checking your mailbox…");
    expect(draftStageLine(undefined, true)).toBe("Checking your mailbox…");
  });
});
