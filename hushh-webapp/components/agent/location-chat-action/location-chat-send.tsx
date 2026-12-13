import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";

/** Keep the action beside the current chat reply as its conversation advances. */
export function LocationChatSend({ host, label, busy, onSend }: {
  host?: HTMLElement | null;
  label: string;
  busy: boolean;
  onSend: () => void;
}) {
  const button = <Button type="button" size="sm" className="min-h-11 rounded-full px-4"
    isLoading={busy} onClick={onSend}>{label}</Button>;
  // Always fall back to inline rendering when no portal host is attached so the
  // action button (e.g. "Create public link") never silently disappears.
  return host ? createPortal(button, host) : button;
}
