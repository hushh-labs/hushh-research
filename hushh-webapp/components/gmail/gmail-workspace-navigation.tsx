"use client";

import type { ReactNode } from "react";

import { VoiceSurfaceActivityBoundary } from "@/lib/finance/actions/voice-surface-activity";
import { mailTab, placeLabel, type MailPlace, type MailTab } from "@/lib/mail/mail-inbox-sections";

import type { GmailDeepLinkWorkspace } from "@/lib/navigation/routes";
import styles from "./mail-workspace.module.css";

/**
 * Everywhere Mail can be. `kyc` names the KYC request-and-review screen, which is its own route and is
 * never offered here.
 */
export type GmailWorkspace = MailPlace | "kyc";

/** What the Mail screen shows for a link; `kyc` is its own screen, and an old link to Receipts opens the Overview. */
export function gmailWorkspaceView(workspace: GmailDeepLinkWorkspace): MailPlace {
  return workspace === "kyc" || workspace === "receipts" ? "overview" : workspace;
}

/** The tab a value belongs to. */
export const gmailWorkspaceTab = (workspace: GmailWorkspace): MailTab => mailTab(gmailWorkspaceView(workspace));

/**
 * Mail: its tabs, search and lists, then the Overview and Follow-ups. Those two are one panel, because they
 * show parts of the same check. It stays mounted, so going back shows it as it was, but it can be reached
 * and publish voice actions only while one of them is open.
 */
export function MailPlaces({ value, mail, children }: {
  value: GmailWorkspace;
  /** The tabs, search and the list that is open. */
  mail: ReactNode;
  children: ReactNode;
}) {
  const open = value === "overview" || value === "followups";
  return (
    <div className={styles.places}>
      {mail}
      <VoiceSurfaceActivityBoundary active={open}>
        <section hidden={!open} aria-label={placeLabel(value === "followups" ? value : "overview")} className={`space-y-4 ${styles.place}`}>
          {children}
        </section>
      </VoiceSurfaceActivityBoundary>
    </div>
  );
}
