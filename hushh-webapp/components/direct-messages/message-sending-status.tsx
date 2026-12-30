import { Clock } from "@/components/icons";

/**
 * Takes the place, and the size, of the sent mark while a message is on its
 * way, so nothing in the bubble moves when it is confirmed.
 */
export function MessageSendingStatus({ sending, className }: { sending: boolean; className?: string }) {
  return (
    <span role="status" className={className}>
      {sending ? <Clock aria-hidden="true" className="h-3.5 w-3.5 shrink-0" /> : null}
      <span className={sending ? "sr-only" : undefined}>{sending ? "Sending" : "Not confirmed"}</span>
    </span>
  );
}
