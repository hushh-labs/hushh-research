"use client";

import Link from "next/link";
import { FileText, Mail, X } from "@/components/icons";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import connectTypography from "@hushh/morphy/ui/connect-type-scale.module.css";
import styles from "./calendar-connector-required-dialog.module.css";

export type CalendarRequiredConnector = "mail" | "drive";

const COPY: Record<
  CalendarRequiredConnector,
  { title: string; body: string; cta: string; route: string }
> = {
  mail: {
    title: "Connect your Mail connector",
    body: "Connect your Mail account in Connectors so Calendar can draft follow-ups, decline notes, and rescheduling emails automatically.",
    cta: "Connect Mail",
    route: "/one/connected-systems",
  },
  drive: {
    title: "Connect your Drive connector",
    body: "Connect your Drive account in Connectors so Calendar can load meeting recordings, transcripts, and notes docs.",
    cta: "Connect Drive",
    route: "/one/connected-systems",
  },
};

/**
 * Clean Apple-HIG popup shown ONLY when a user who has not yet connected Mail or Drive
 * taps a Mail- or Drive-dependent control inside `/one/calendar`. Routes directly to
 * Hushh's existing Connectors page (`/one/connected-systems`) so zero OAuth scopes are
 * ever added to Calendar.
 */
export function CalendarConnectorRequiredDialog({
  open,
  connector,
  onClose,
  secondaryLabel,
  onSecondaryAction,
  secondaryBusy = false,
}: {
  open: boolean;
  connector: CalendarRequiredConnector | null;
  onClose: () => void;
  secondaryLabel?: string;
  onSecondaryAction?: () => void;
  secondaryBusy?: boolean;
}) {
  if (!open || !connector) return null;
  const spec = COPY[connector];

  return (
    <Dialog
      modal
      open
      onOpenChange={next => {
        if (!next && !secondaryBusy) onClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        srDescription={spec.title}
        className={`sm:max-w-[400px] gap-0 overflow-hidden rounded-[24px] p-0 shadow-2xl ${connectTypography.surface}`}
        data-one-type-scale="16-14-12"
        data-connect-type-scale="page"
        data-calendar-connector-dialog={connector}
      >
        <div className={styles.shell}>
          <div className={styles.topRow}>
            <span className={styles.badge} data-connector={connector} aria-hidden="true">
              {connector === "mail" ? (
                <Mail size={22} strokeWidth={1.85} />
              ) : (
                <FileText size={22} strokeWidth={1.85} />
              )}
            </span>
            <button
              type="button"
              className={styles.closeBtn}
              aria-label="Close"
              disabled={secondaryBusy}
              onClick={onClose}
            >
              <X aria-hidden size={20} strokeWidth={1.85} />
            </button>
          </div>

          <div className={styles.copy}>
            <DialogTitle className={styles.title}>{spec.title}</DialogTitle>
            <DialogDescription className={styles.body}>{spec.body}</DialogDescription>
          </div>

          <div className={styles.actions}>
            <Link
              href={spec.route}
              className={styles.primaryBtn}
              onClick={onClose}
            >
              {spec.cta}
            </Link>
            <button
              type="button"
              className={styles.secondaryBtn}
              disabled={secondaryBusy}
              onClick={onSecondaryAction ?? onClose}
            >
              {secondaryBusy ? "Working…" : secondaryLabel ?? "Not now"}
            </button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
