"use client";

import type { ReactNode } from "react";
import { Check } from "@/components/icons";
import { SettingsRow } from "@/components/app-ui/settings-ui";
import { ConnectionPersonAvatar } from "@/components/connections/connection-person-avatar";
import type { OneLocationCircleEligibleConnection } from "@/lib/one-location/types";
import { connectAvatarFallbackClassName } from "@/lib/connections/avatar-tone";
import { connectPersonName, connectPersonSelectionDetail } from "@/lib/connections/person-label";
import { cn } from "@/lib/utils";

export function CirclePersonSelectionDetail({
  person,
}: {
  person: Parameters<typeof connectPersonSelectionDetail>[0];
}) {
  const detail = connectPersonSelectionDetail(person);
  return (
    <>
      {detail}
      {person.connectedFromContacts ? (
        <span className="sr-only">{detail ? " · " : ""}Connected from your contacts</span>
      ) : null}
    </>
  );
}

/** Shared presentation; each Circle flow retains its eligibility and mutation owner. */
export function CirclePersonSelectionRow({
  person,
  selected,
  disabled,
  onToggle,
  ariaLabel,
  description,
  testId,
}: {
  person: OneLocationCircleEligibleConnection;
  selected: boolean;
  disabled: boolean;
  onToggle: () => void;
  ariaLabel?: string;
  description?: ReactNode;
  testId?: string;
}) {
  const name = connectPersonName(person);
  return (
    <SettingsRow
      layout="person"
      leadingInteractive
      className="[&>.grid]:!min-h-[48px] [&>.grid]:!px-3.5 [&>.grid]:!py-1.5 after:!left-[62px]"
      leading={
        <ConnectionPersonAvatar
          userId={person.userId}
          size="compact"
          className="!size-9 max-[350px]:!size-8"
          fallbackClassName={connectAvatarFallbackClassName(person.userId)}
          photoUrl={person.photoUrl}
          label={name}
          verified={Boolean(person.isRia)}
          fromContacts={person.connectedFromContacts}
        />
      }
      title={name}
      description={
        description !== undefined ? (
          description
        ) : (
          <CirclePersonSelectionDetail person={person} />
        )
      }
      ariaPressed={selected}
      ariaLabel={ariaLabel ?? `${selected ? "Deselect" : "Select"} ${name}`}
      describeContent
      disabled={disabled}
      trailing={
        <span
          aria-hidden="true"
          className={cn(
            "flex size-[18px] shrink-0 items-center justify-center rounded-full border-[1.5px]",
            selected
              ? "border-[color:var(--app-accent)] bg-[color:var(--app-accent)] text-[color:var(--app-accent-fg)]"
              : "border-border bg-transparent",
          )}
        >
          {selected ? <Check className="size-2.5" weight="bold" /> : null}
        </span>
      }
      onClick={onToggle}
      testId={testId}
    />
  );
}
