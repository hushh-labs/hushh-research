import { act, fireEvent, render, screen } from "@testing-library/react";
import { toast } from "sonner";
import { expect, it, vi } from "vitest";

import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Toaster } from "@/components/ui/sonner";

it("lets Undo on a notice be pressed while a dialog is open, and keeps the dialog", async () => {
  const undo = vi.fn();
  const change = vi.fn();
  render(
    <>
      <Toaster />
      <Dialog open onOpenChange={change}>
        <DialogContent><DialogTitle>New email</DialogTitle><DialogDescription>Words</DialogDescription></DialogContent>
      </Dialog>
    </>,
  );
  act(() => { toast("Sending in 30 seconds.", { duration: Infinity, action: { label: "Undo", onClick: undo } }); });
  const button = await screen.findByText("Undo");
  expect(button.closest("[data-sonner-toast]")).toHaveClass("pointer-events-auto");
  // The dialog starts to listen one tick after it opens.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  fireEvent.pointerDown(button, { pointerType: "mouse", button: 0 });
  fireEvent.click(button);
  expect(undo).toHaveBeenCalledTimes(1);
  expect(change).not.toHaveBeenCalled();
});
