import { toast } from "sonner";

/**
 * Puts something out of sight at once, saves that, and offers Undo. A save that fails brings it back and
 * says so. One notice at a time, so clearing several things never stacks up.
 */
export function dismissWithUndo(text: string, act: { hide: () => void; show: () => void; remove: () => Promise<void>; restore: () => Promise<void> }) {
  const id = "mail-dismiss";
  const failed = (error: unknown, options?: { id: string }) =>
    toast.error(error instanceof Error && error.message ? error.message : "That did not save. Try again.", options);
  act.hide();
  const saved = act.remove().then(() => true, (error: unknown) => { act.show(); failed(error, { id }); return false; });
  toast(text, {
    id,
    action: {
      label: "Undo",
      onClick: () => void saved.then(async (done) => {
        if (!done) return;
        // The notice is already closing, and would take a message under the same id with it.
        try { await act.restore(); act.show(); } catch (error) { failed(error); }
      }),
    },
  });
}
