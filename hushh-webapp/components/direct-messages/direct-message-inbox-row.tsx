"use client";

import { PersonSelectionSurface } from "@/components/connections/person-selection-surface";
import { useRef, useState, type ReactNode } from "react";
import {
  Archive,
  ArchiveRestore,
  MoreHorizontal,
  Pin,
  PinOff,
  Trash2,
} from "@/components/icons";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useLongPress } from "@hushh/morphy/ui/hooks/use-long-press";
import styles from "./direct-messages-page.module.css";

export function DirectMessageInboxRow({
  label,
  active,
  disabled,
  pinned = false,
  archived = false,
  onOpen,
  onPrefetch,
  onTogglePin,
  onToggleArchive,
  onDelete,
  children,
  actions,
}: {
  label: string;
  active: boolean;
  disabled: boolean;
  pinned?: boolean;
  archived?: boolean;
  onOpen: () => void;
  onPrefetch?: () => void;
  onTogglePin?: () => void;
  onToggleArchive?: () => void;
  onDelete: () => void;
  children: ReactNode;
  actions?: ReactNode | ((closeMenu: () => void) => ReactNode);
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const held = useRef(false);
  const hold = useLongPress(disabled || menuOpen, true);
  return <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
    <div className={styles.conversationItem} role="group" aria-label={`${label} chat`}>
      <PersonSelectionSurface type="button" className={styles.conversationRow} aria-label={label} data-active={active ? "true" : undefined}
        aria-current={active ? "true" : undefined}
        disabled={disabled}
        onPointerEnter={() => { if (!disabled && !active) onPrefetch?.(); }}
        onFocus={() => { if (!disabled && !active) onPrefetch?.(); }}
        onPointerDown={(event) => {
          held.current = false;
          hold.start(event, () => { held.current = true; setMenuOpen(true); });
        }}
        onPointerMove={hold.move} onPointerUp={hold.cancel} onPointerCancel={hold.cancel} onPointerLeave={hold.cancel}
        onContextMenu={(event) => { event.preventDefault(); hold.cancel(); if (!disabled) { held.current = true; setMenuOpen(true); } }}
        onClick={(event) => {
          if (held.current && event.detail !== 0) { event.preventDefault(); held.current = false; return; }
          onOpen();
        }}>
        {children}
      </PersonSelectionSurface>
      <DropdownMenuTrigger asChild>
        <button type="button" className={styles.conversationOptions} aria-label="Chat options" disabled={disabled}>
          <MoreHorizontal className="size-5" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
    </div>
    <DropdownMenuContent
      align="end"
      data-one-type-scale="16-14-12"
      data-messages-type-scale
      onOpenAutoFocus={(event) => {
        const firstItem = event.currentTarget.querySelector<HTMLElement>('[role="menuitem"]:not([data-disabled])');
        if (firstItem) {
          event.preventDefault();
          firstItem.focus();
        }
      }}
    >
      {typeof actions === "function" ? actions(() => setMenuOpen(false)) : actions}
      {onTogglePin && !archived ? (
        <DropdownMenuItem disabled={disabled} onSelect={onTogglePin}>
          {pinned ? (
            <PinOff className="size-4" aria-hidden="true" />
          ) : (
            <Pin className="size-4" aria-hidden="true" />
          )}
          {pinned ? "Unpin chat" : "Pin chat"}
        </DropdownMenuItem>
      ) : null}
      {onToggleArchive ? (
        <DropdownMenuItem disabled={disabled} onSelect={onToggleArchive}>
          {archived ? (
            <ArchiveRestore className="size-4" aria-hidden="true" />
          ) : (
            <Archive className="size-4" aria-hidden="true" />
          )}
          {archived ? "Unarchive chat" : "Archive chat"}
        </DropdownMenuItem>
      ) : null}
      <DropdownMenuSeparator />
      <DropdownMenuItem variant="destructive" disabled={disabled} onSelect={onDelete}>
        <Trash2 className="size-4" aria-hidden="true" /> Delete chat
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>;
}
