import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MailUnreadNotice } from "@/components/gmail/mail-unread-notice";

afterEach(cleanup);
const waiting = (count: number, failed = false) => ({ count, nextAt: null, failed });
const says = () => screen.getByRole("status").textContent;

describe("MailUnreadNotice", () => {
  it("counts every mailbox, says that One is checking, and then what came of it", () => {
    const read = vi.fn();
    const at = (busy: boolean, counts: number[], needs: string[]) =>
      <MailUnreadNotice busy={busy} onReadNow={read} needs={needs} pending={counts.map((count) => waiting(count))} />;
    const { rerender } = render(at(false, [1, 2], ["a"]));
    expect(says()).toBe("3 emails not checked by One yet.");
    fireEvent.click(screen.getByRole("button", { name: "Check 3 emails now" }));
    expect(read).toHaveBeenCalledOnce();
    expect(says()).toContain("One is checking 3 emails.");
    rerender(at(true, [1, 2], ["a"]));
    expect(screen.queryByRole("button")).toBeNull();
    rerender(at(false, [0, 0], ["a", "b"]));
    expect(says()).toBe("One checked 3 emails. 1 new one needs you, under Needs your attention.");
    // Follow-ups found by that check arrive a moment later.
    rerender(at(false, [0, 0], ["a", "b", "c"]));
    expect(says()).toBe("One checked 3 emails. 2 new ones need you, under Needs your attention.");
  });

  it("offers Try again after a check that failed, and never calls it done", () => {
    const at = (busy: boolean, failed: boolean) => <MailUnreadNotice busy={busy} onReadNow={() => {}} pending={[waiting(1)]} failed={failed} />;
    const { rerender } = render(at(false, false));
    fireEvent.click(screen.getByRole("button", { name: "Check 1 email now" }));
    rerender(at(true, false));
    rerender(at(false, true));
    expect(says()).toBe("One couldn't check your mail. 1 email not checked by One yet.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    rerender(at(true, false));
    rerender(at(false, false));
    expect(says()).toBe("That check did not get to them. Try again in a few minutes. 1 email not checked by One yet.");
  });

  it("says the number is not final while older mail is listed, and is absent when nothing waits", () => {
    const { container, rerender } = render(<MailUnreadNotice busy listing onReadNow={() => {}} pending={[waiting(340)]} />);
    expect(says()).toBe("One is still going through older mail. 340 emails found so far.");
    expect(screen.queryByRole("button")).toBeNull();
    rerender(<MailUnreadNotice busy={false} onReadNow={() => {}} pending={[waiting(0)]} />);
    expect(container.textContent).toBe("");
  });
});
