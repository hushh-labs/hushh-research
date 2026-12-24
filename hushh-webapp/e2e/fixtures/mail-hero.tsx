import { createRoot } from "react-dom/client";
import { MailHero } from "@/components/gmail/mail-hero";
import { MailInboxBanner } from "@/components/gmail/mail-inbox-frame";
import { MailOverviewBanner } from "@/components/gmail/mail-overview-banner";
import mailStyles from "@/components/gmail/mail-workspace.module.css";
import type { MailBrief } from "@/lib/mail/mail-brief-client";

// Every Mail banner as its screen draws it, once with everyday words and once with the longest.
const noop = () => {};
const brief = (over: Partial<MailBrief["coverage"]>): MailBrief => ({
  account: "acct", generatedAt: "2026-12-05T09:00:00.000Z", attention: [], updates: [], reminders: [],
  coverage: { messages: 12, windowDays: 7, mayBePartial: false, ...over },
});
createRoot(document.getElementById("root")!).render(
  <div className={mailStyles.typography} data-one-type-scale="16-14-12" style={{ maxWidth: 1056, margin: "auto", padding: 16, display: "grid", gap: 16, gridTemplateColumns: "minmax(0, 1fr)" }}>
    <MailHero variant="overview"><h2>Your mail</h2></MailHero>
    <MailInboxBanner />
    <MailInboxBanner unread={12} checkedAt={1796000000000} onCheck={noop} />
    <MailInboxBanner unread={12345} checkedAt={1796000000000} checking onCheck={noop} />
    <MailOverviewBanner brief={brief({})} name="Neha" needsInput={3} review={noop} failed={false} changeHistory={noop} />
    <MailOverviewBanner brief={{ ...brief({ initialBootstrapCompleted: true }), lastSyncedAt: 1796000000 }} name="Neha" needsInput={12} review={noop} failed={false} changeHistory={noop} />
    <MailOverviewBanner brief={brief({ mayBePartial: true, historySince: 1734000000 })} name="Bartholomew-Christopherson" needsInput={1248} review={noop} failed changeHistory={noop} />
  </div>,
);
