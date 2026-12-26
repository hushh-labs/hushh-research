import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { MailSearchBox } from "@/components/gmail/mail-search";

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => true }));

it("focuses the phone search without scrolling the page away from it", async () => {
  const focus = vi.spyOn(HTMLInputElement.prototype, "focus");
  render(<MailSearchBox boxes={[]} people={{ match: () => [] } as never} search={null} opened onOpenChange={vi.fn()} onSearch={vi.fn()} onOpenMail={vi.fn()} onClear={vi.fn()} />);
  expect(await screen.findByRole("combobox", { name: "Search mail" })).toHaveFocus();
  expect(focus.mock.calls).toEqual([[{ preventScroll: true }]]);
});
