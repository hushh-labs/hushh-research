import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { MailDraftWait, draftStageLine } from "@/components/gmail/mail-draft-wait";

afterEach(cleanup);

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

describe("the wait view", () => {
  it("shows placeholders until words exist, then the words, announced only by its stage line", () => {
    const { rerender } = render(<MailDraftWait />);
    expect(screen.queryByTestId("draft-words")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Preparing your draft…");
    rerender(<MailDraftWait progress={{ stage: "writing", again: false, text: "Hi Sharu,\n\nThank you." }} />);
    const words = screen.getByTestId("draft-words");
    expect(words).toHaveTextContent("Hi Sharu, Thank you.");
    expect(words).toHaveAttribute("aria-live", "off");
    expect(screen.getAllByRole("status")).toHaveLength(1);
  });
});
