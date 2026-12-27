import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { MailboxesUnavailable } from "@/components/gmail/mail-mailbox-status";

it("names a mailbox that is not shown and signs that one in", () => {
  const onSignIn = vi.fn();
  const { rerender } = render(<MailboxesUnavailable busy={false} onSignIn={onSignIn} mailboxes={[{ id: "a", address: "alex@example.com" }]} />);
  expect(screen.getByRole("list", { name: "Mailboxes not shown" })).toHaveTextContent("alex@example.comNeeds sign-in. Its mail is not shown.");
  fireEvent.click(screen.getByRole("button", { name: "Sign in to alex@example.com" }));
  expect(onSignIn).toHaveBeenCalledExactlyOnceWith("a");
  rerender(<MailboxesUnavailable busy={false} onSignIn={onSignIn} mailboxes={[]} />);
  expect(screen.queryByRole("list")).toBeNull();
});
