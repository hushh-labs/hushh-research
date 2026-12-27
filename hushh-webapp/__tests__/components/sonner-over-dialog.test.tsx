import { act, fireEvent, screen } from "@testing-library/react";
import { createRoot } from "react-dom/client";
import { toast } from "sonner";
import { expect, it, vi } from "vitest";

import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Toaster } from "@/components/ui/sonner";

it("lets Undo on a notice be pressed while a dialog is open, and keeps the dialog", async () => {
  Element.prototype.setPointerCapture ??= () => undefined; // Not in jsdom.
  const undo = vi.fn();
  const change = vi.fn();
  // On the document, as Next does it: the dialog listens there too, so stopping the press on the way would not be enough.
  const root = createRoot(document);
  await act(async () => root.render(
    <html lang="en">
      <body>
        <Toaster />
        <p>Page</p>
        <Dialog open onOpenChange={change}>
          <DialogContent><DialogTitle>New email</DialogTitle><DialogDescription>Words</DialogDescription></DialogContent>
        </Dialog>
      </body>
    </html>,
  ));
  await act(async () => { toast("Sending in 30 seconds.", { duration: Infinity, action: { label: "Undo", onClick: undo } }); });
  const button = await screen.findByText("Undo");
  expect(button.closest("[data-sonner-toast]")).toHaveClass("pointer-events-auto");
  // The dialog starts to listen one tick after it opens.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  const press = (what: Element) => { fireEvent.pointerDown(what, { pointerType: "mouse", button: 0 }); fireEvent.click(what); };
  press(button);
  expect(undo).toHaveBeenCalledTimes(1);
  expect(change).not.toHaveBeenCalled();
  press(screen.getByText("Page"));
  expect(change).toHaveBeenCalledWith(false);
  await act(async () => root.unmount());
});
