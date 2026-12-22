import { Check, CheckCheck } from "@/components/icons";
import type { DirectMessage } from "@/lib/services/direct-messages-service";

/** Receipt status is projected by the server; rendering it never acknowledges a read. */
export function MessageDeliveryStatus({ message, className }: {
  message: Pick<DirectMessage, "readAt" | "deliveredAt">;
  className?: string;
}) {
  const status = message.readAt ? "Read" : message.deliveredAt ? "Delivered" : "Sent";
  const Icon = status === "Sent" ? Check : CheckCheck;
  return <span role="img" className={className} aria-label={status} title={status}>
    <Icon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
  </span>;
}
