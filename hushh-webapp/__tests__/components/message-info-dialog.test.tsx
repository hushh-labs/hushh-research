import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MessageInfoDialog } from "@/components/direct-messages/message-info-dialog";

const sentAt = "2026-12-15T08:00:00Z";

describe("Message info", () => {
  it("shows canonical sent/read times without inventing a delivery time", () => {
    const view = render(<MessageInfoDialog open onOpenChange={vi.fn()} sentAt={sentAt}
      receipt={{ kind: "people", delivered: true, readAt: null }} />);
    const dialog = screen.getByRole("dialog", { name: "Message info" });
    expect(within(dialog).getByText("Confirmed")).toBeVisible();
    expect(within(dialog).getByText("Not yet confirmed")).toBeVisible();
    expect(dialog.querySelectorAll("time")).toHaveLength(1);
    const readAt = "2026-12-15T08:01:00Z";
    view.rerender(<MessageInfoDialog open onOpenChange={vi.fn()} sentAt={sentAt}
      receipt={{ kind: "people", delivered: true, readAt }} />);
    expect(dialog.querySelectorAll("time")).toHaveLength(2);
    expect(dialog.querySelector('time[datetime="2026-12-15T08:01:00.000Z"]')).not.toBeNull();
    expect(dialog).not.toHaveTextContent("Not yet confirmed");
  });

  it("does not expose incoming receipts and handles malformed timestamps", () => {
    render(<MessageInfoDialog open onOpenChange={vi.fn()} sentAt="invalid" />);
    const dialog = screen.getByRole("dialog", { name: "Message info" });
    expect(dialog).toHaveTextContent("Time unavailable");
    expect(dialog).not.toHaveTextContent("Read");
    expect(dialog).not.toHaveTextContent("Delivery");
  });

  it("shows a separate recorded delivery acknowledgement when available", () => {
    render(<MessageInfoDialog open onOpenChange={vi.fn()} sentAt={sentAt}
      receipt={{ kind: "people", delivered: true, deliveredAt: "2026-12-15T08:00:30Z", readAt: "2026-12-15T08:01:00Z" }} />);
    const dialog = screen.getByRole("dialog", { name: "Message info" });
    expect(dialog.querySelectorAll("time")).toHaveLength(3);
    expect(dialog.querySelector('time[datetime="2026-12-15T08:00:30.000Z"]')).not.toBeNull();
    expect(dialog.querySelector('time[datetime="2026-12-15T08:01:00.000Z"]')).not.toBeNull();
  });

  it.each([
    [0, 0, "No recipients"], [3, 2, "2 of 3"], [null, 0, "Receipt unavailable"],
    [2, 3, "Receipt unavailable"], [2, -1, "Receipt unavailable"],
  ])("reports only supported Circle receipt counts (%s, %s)", (recipientCount, readCount, label) => {
    render(<MessageInfoDialog open onOpenChange={vi.fn()} sentAt={sentAt}
      receipt={{ kind: "circle", recipientCount: recipientCount as number | null, readCount: readCount as number }} />);
    const dialog = screen.getByRole("dialog", { name: "Message info" });
    expect(dialog).toHaveTextContent(label as string);
    expect(dialog.querySelectorAll("time")).toHaveLength(1);
  });
});
