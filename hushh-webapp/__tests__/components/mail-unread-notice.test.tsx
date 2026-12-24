import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { MailUnreadNotice } from "@/components/gmail/mail-unread-notice";

describe("MailUnreadNotice", () => {
  it("counts every mailbox and reads on request", () => {
    const read = vi.fn();
    render(<MailUnreadNotice busy={false} onReadNow={read}
      pending={[{ count: 1, nextAt: null, failed: false }, { count: 2, nextAt: null, failed: false }]} />);
    expect(screen.getByRole("status").textContent).toContain("3 emails not read yet");
    fireEvent.click(screen.getByRole("button", { name: "Read now" }));
    expect(read).toHaveBeenCalledOnce();
  });

  it("offers Try again after a failed read and is absent when nothing waits", () => {
    const { container, rerender } = render(<MailUnreadNotice busy={false} onReadNow={() => {}}
      pending={[{ count: 1, nextAt: null, failed: true }]} />);
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    rerender(<MailUnreadNotice busy={false} onReadNow={() => {}} pending={[{ count: 0, nextAt: null, failed: false }]} />);
    expect(container.textContent).toBe("");
  });
});
