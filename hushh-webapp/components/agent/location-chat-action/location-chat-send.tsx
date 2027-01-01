import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { ONE_CHAT_MUSE_CARD_CLASSNAME } from "@/components/agent/chat-message-styles";
import { Button } from "@/components/ui/button";

/** Keep the action beside the current chat reply as its conversation advances. */
export function LocationChatSend({
  host,
  label,
  busy,
  disabled = false,
  onSend,
  onCancel,
  cancelLabel = "Cancel",
  noteValue,
  onNoteChange,
  notePlaceholder,
  noteMaxLength,
  footer,
}: {
  host?: HTMLElement | null;
  label: string;
  busy: boolean;
  disabled?: boolean;
  onSend: () => void;
  onCancel?: () => void;
  cancelLabel?: string;
  noteValue?: string;
  onNoteChange?: (value: string) => void;
  notePlaceholder?: string;
  noteMaxLength?: number;
  footer?: ReactNode;
}) {
  const buttons = (
    <div className="flex flex-wrap items-center gap-2">
      <Button type="button" size="sm" className="min-h-11 rounded-full px-4" data-testid="location-chat-confirm"
        disabled={disabled} isLoading={busy} onClick={onSend}>{label}</Button>
      {onCancel ? (
        <Button type="button" size="sm" variant="outline" className="min-h-11 rounded-full px-4"
          disabled={busy} onClick={onCancel}>{cancelLabel}</Button>
      ) : null}
    </div>
  );
  const controls = onNoteChange ? (
    <div className={`${ONE_CHAT_MUSE_CARD_CLASSNAME} mt-2.5 space-y-2.5 p-3.5`}>
      <input
        type="text"
        aria-label="SMS alert note"
        value={noteValue ?? ""}
        onChange={(event) => onNoteChange(event.target.value)}
        placeholder={notePlaceholder ?? "Optional note (e.g. I am not safe)"}
        maxLength={noteMaxLength}
        disabled={busy}
        className="h-10 w-full rounded-xl border border-border/70 bg-background px-3 text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground focus:border-primary"
      />
      {buttons}
    </div>
  ) : (
    <div className="mt-2 max-w-md">{buttons}{footer}</div>
  );
  // Always fall back to inline rendering when no portal host is attached so the
  // action button (e.g. "Create public link") never silently disappears.
  return host ? createPortal(controls, host) : controls;
}
