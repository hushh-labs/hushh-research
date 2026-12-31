"use client";

import { Mail, X } from "@/components/icons";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import connectTypography from "@hushh/morphy/ui/connect-type-scale.module.css";
import { ProfileConnectorsLink } from "@/components/profile/profile-connectors-link";
import presentationStyles from "./calendar-presentation.module.css";
import styles from "./calendar-connector-required-dialog.module.css";

export type CalendarRequiredConnector = "mail";

const COPY: Record<CalendarRequiredConnector, { title: string; body: string; cta: string; connectorId: string }> = {
  mail: {
    title: "Connect Gmail",
    body: "Connect your Gmail account in Connectors so Calendar can draft follow-ups, decline notes, and rescheduling emails automatically.",
    cta: "Connect Gmail",
    connectorId: "gmail",
  },
};

/**
 * Popup shown only when someone who has not connected Gmail taps a control inside `/one/calendar`
 * that needs it. It opens Gmail in Connectors over this screen, so no OAuth scope is ever added to
 * Calendar. Drive says the same thing in one short notice: see `calendar-drive-notice`.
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
        className={`${presentationStyles.layer} sm:max-w-[400px] gap-0 overflow-hidden rounded-[24px] p-0 shadow-2xl ${connectTypography.surface}`}
        data-one-type-scale="16-14-12"
        data-connect-type-scale="page"
        data-calendar-connector-dialog={connector}
      >
        <div className={styles.shell}>
          <div className={styles.topRow}>
            <span className={styles.badge} data-connector={connector} aria-hidden="true">
              <Mail size={22} strokeWidth={1.85} />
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
            <ProfileConnectorsLink
              connectorId={spec.connectorId}
              className={styles.primaryBtn}
              onClick={onClose}
            >
              {spec.cta}
            </ProfileConnectorsLink>
            <button
              type="button"
              className={styles.secondaryBtn}
              disabled={secondaryBusy}
              onClick={onSecondaryAction ?? onClose}
            >
              {secondaryBusy ? "Working" : secondaryLabel ?? "Not now"}
            </button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
