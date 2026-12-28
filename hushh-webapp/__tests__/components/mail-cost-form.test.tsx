import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { MailCostForm } from "@/components/gmail/mail-cost-form";

it("saves only when the button is pressed, never while a currency is chosen", () => {
  const onSave = vi.fn();
  render(<MailCostForm currency="USD" onSave={onSave} onCancel={vi.fn()} />);
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Rent" } });
  fireEvent.change(screen.getByLabelText("Amount"), { target: { value: "1,200" } });
  const currency = screen.getByLabelText<HTMLSelectElement>("Currency");
  fireEvent.change(currency, { target: { value: "INR" } });
  // What a browser does for Enter: it presses the form's submit button, when there is one, and submits.
  currency.form!.querySelector<HTMLButtonElement>("[type=submit]")?.click();
  fireEvent.submit(currency.form!);
  expect(onSave).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  expect(onSave).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "Rent", money: { currency: "INR", minor: 120_000 } }));
});
