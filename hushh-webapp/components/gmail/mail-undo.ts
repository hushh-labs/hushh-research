import { toast } from "sonner";

/** Long enough to read what changed and press Undo. */
export const UNDO_MS = 10_000;
/** Above the bar at the bottom, so a message from a Mail list never sits on the tabs and the heading. */
export const MAIL_NOTICE = { position: "bottom-center" } as const;

/**
 * Puts something out of sight at once, saves that, and offers Undo. A save that fails brings it back and
 * says so. Only the newest notice shows. Each is its own: one that replaced another would take over the
 * time that one had left, and could close before it is read.
 */
export function dismissWithUndo(text: string, act: { hide: () => void; show: () => void; remove: () => Promise<void>; restore: () => Promise<void> }) {
  const failed = (error: unknown, options?: { id: string | number }) =>
    toast.error(error instanceof Error && error.message ? error.message : "That did not save. Try again.", { ...MAIL_NOTICE, ...options, action: undefined });
  act.hide();
  const saved = act.remove().then(() => true, (error: unknown) => { act.show(); failed(error, { id }); return false; });
  const id = toast(text, {
    ...MAIL_NOTICE,
    duration: UNDO_MS,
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
