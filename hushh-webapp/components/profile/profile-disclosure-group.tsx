"use client";

import { useId, useState, type ComponentType, type ReactNode } from "react";
import { ChevronDownIcon } from "@/components/icons";
import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import { cn } from "@/lib/utils";

/**
 * Collapsible settings group that starts closed by default to prevent
 * excess vertical scrolling on Profile, Account, Preferences, and Trusted Devices.
 */
export function ProfileDisclosureGroup({
  title,
  description,
  icon,
  tone = "default",
  defaultOpen = false,
  testId,
  children,
}: {
  title: string;
  description?: string;
  icon?: ComponentType<any>;
  tone?: "default" | "destructive";
  defaultOpen?: boolean;
  testId?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const contentId = useId();

  return (
    <SettingsGroup separatorInset>
      <SettingsRow
        icon={icon}
        iconTone="capability"
        tone={tone}
        title={title}
        description={description}
        ariaPressed={open}
        testId={testId}
        onClick={() => setOpen((prev) => !prev)}
        trailing={
          <ChevronDownIcon
            className={cn(
              "size-4 text-muted-foreground transition-transform duration-180 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
              open && "rotate-180",
            )}
            aria-hidden="true"
          />
        }
      />
      {open ? (
        // `display: contents` keeps each disclosed SettingsRow as a direct
        // child of the parent SettingsGroup so `rowSizing="uniform"` (`grid
        // auto-rows-fr`) never stretches every sibling row to the combined
        // multi-row height of the expanded section.
        <div
          id={contentId}
          data-testid={testId ? `${testId}-content` : undefined}
          className="contents"
        >
          {children}
        </div>
      ) : null}
    </SettingsGroup>
  );
}

/**
 * Inline disclosure row inside an existing SettingsGroup so secondary rows
 * stay one tap away without extending the initial viewport wall.
 */
export function ProfileInlineDisclosure({
  title,
  description,
  icon,
  defaultOpen = false,
  testId,
  children,
}: {
  title: string;
  description?: string;
  icon?: ComponentType<any>;
  defaultOpen?: boolean;
  testId?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const contentId = useId();

  return (
    <>
      <SettingsRow
        icon={icon}
        iconTone="capability"
        title={title}
        description={description}
        ariaPressed={open}
        testId={testId}
        onClick={() => setOpen((prev) => !prev)}
        trailing={
          <ChevronDownIcon
            className={cn(
              "size-4 text-muted-foreground transition-transform duration-180 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
              open && "rotate-180",
            )}
            aria-hidden="true"
          />
        }
      />
      {open ? (
        // `display: contents` keeps each disclosed SettingsRow as a direct
        // child of the parent SettingsGroup so `rowSizing="uniform"` (`grid
        // auto-rows-fr`) never stretches every sibling row to the combined
        // multi-row height of the expanded section.
        <div
          id={contentId}
          data-testid={testId ? `${testId}-content` : undefined}
          className="contents"
        >
          {children}
        </div>
      ) : null}
    </>
  );
}
