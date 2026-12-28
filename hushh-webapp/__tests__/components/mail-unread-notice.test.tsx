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

  it("keeps the answer to a check as it was when a card is dismissed or a later check finds more", () => {
    const at = (busy: boolean, count: number, needs: string[]) => <MailUnreadNotice busy={busy} onReadNow={() => {}} needs={needs} pending={[waiting(count)]} />;
    const { rerender } = render(at(false, 2, ["a"]));
    fireEvent.click(screen.getByRole("button", { name: "Check 2 emails now" }));
    rerender(at(true, 2, ["a"]));
    rerender(at(false, 0, ["a", "b"]));
    const answer = "One checked 2 emails. 1 new one needs you, under Needs your attention.";
    expect(says()).toBe(answer);
    rerender(at(false, 0, ["a"]));
    expect(says()).toBe(answer);
    // Putting it back does not count it twice.
    rerender(at(false, 0, ["a", "b"]));
    expect(says()).toBe(answer);
    // A check the owner did not ask for finds another one.
    rerender(at(true, 0, ["a", "b"]));
    rerender(at(false, 0, ["a", "b", "c"]));
    expect(says()).toBe(answer);
    // The next ask starts over.
    rerender(at(false, 1, ["a", "b", "c"]));
    fireEvent.click(screen.getByRole("button", { name: "Check 1 email now" }));
    rerender(at(true, 1, ["a", "b", "c"]));
    rerender(at(false, 0, ["a", "b", "c"]));
    expect(says()).toBe("One checked 1 email. Nothing new needs you.");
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

  it("says that a check has not finished with the emails it left, until another check starts", () => {
    const at = (busy: boolean, count: number) => <MailUnreadNotice busy={busy} onReadNow={() => {}} pending={[waiting(count)]} />;
    const { rerender } = render(at(false, 22));
    fireEvent.click(screen.getByRole("button", { name: "Check 22 emails now" }));
    rerender(at(true, 22));
    rerender(at(false, 19));
    expect(says()).toBe("One checked 3 emails. Nothing new needs you. One has not finished with 19 emails. Check again to finish.");
    expect(screen.getByRole("button", { name: "Check 19 emails now" })).toBeVisible();
    rerender(at(true, 19));
    rerender(at(false, 1));
    expect(says()).toContain("1 email not checked by One yet.");
  });

  it("says when the check read an email and could not be sure about it", () => {
    const at = (busy: boolean, count: number, unsure: number) => <MailUnreadNotice busy={busy} onReadNow={() => {}} unsure={unsure} pending={[waiting(count)]} />;
    const { rerender } = render(at(false, 1, 2));
    fireEvent.click(screen.getByRole("button", { name: "Check 1 email now" }));
    rerender(at(true, 1, 2));
    rerender(at(false, 0, 3));
    expect(says()).toBe("One checked 1 email. It could not be sure about 1 conversation, so please look yourself.");
  });

  it("says the number is not final while older mail is listed, and is absent when nothing waits", () => {
    const { container, rerender } = render(<MailUnreadNotice busy listing onReadNow={() => {}} pending={[waiting(340)]} />);
    expect(says()).toBe("One is still going through older mail. 340 emails found so far.");
    expect(screen.queryByRole("button")).toBeNull();
    rerender(<MailUnreadNotice busy={false} onReadNow={() => {}} pending={[waiting(0)]} />);
    expect(container.textContent).toBe("");
  });
});
