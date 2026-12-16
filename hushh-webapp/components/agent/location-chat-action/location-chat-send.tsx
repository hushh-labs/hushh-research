import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";

/** Keep the action beside the current chat reply as its conversation advances. */
export function LocationChatSend({ host, label, busy, onSend, onCancel, cancelLabel = "Cancel" }: {
  host?: HTMLElement | null;
  label: string;
  busy: boolean;
  onSend: () => void;
  onCancel?: () => void;
  cancelLabel?: string;
}) {
  const controls = (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <Button type="button" size="sm" className="min-h-11 rounded-full px-4"
        isLoading={busy} onClick={onSend}>{label}</Button>
      {onCancel ? (
        <Button type="button" size="sm" variant="outline" className="min-h-11 rounded-full px-4"
          disabled={busy} onClick={onCancel}>{cancelLabel}</Button>
      ) : null}
    </div>
  );
  // Always fall back to inline rendering when no portal host is attached so the
  // action button (e.g. "Create public link") never silently disappears.
  return host ? createPortal(controls, host) : controls;
}
