"use client";

import { MailBriefSections, type MailBriefSectionsProps } from "./mail-brief";
import { useOneDisplayName } from "@/lib/agent/use-one-display-name";

/** The Overview and Follow-ups, with the owner's name for their agent. */
export function MailBriefPanel(props: Omit<MailBriefSectionsProps, "agentName">) {
  return <MailBriefSections {...props} agentName={useOneDisplayName()} />;
}
