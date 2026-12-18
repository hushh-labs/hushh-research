"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";

import {
  AppPageContentRegion,
  AppPageShell,
} from "@/components/app-ui/app-page-shell";
import { AlertTriangle, Check, Mail, RefreshCw } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { HushhMark } from "@/lib/morphy-ux/ui/hushh-mark";
import {
  EmailUnsubscribeService,
  manageHrefForCategory,
  type EmailUnsubscribeCategory,
} from "@/lib/services/email-unsubscribe-service";

type PageStatus =
  | "loading"
  | "ready"
  | "submitting"
  | "done"
  | "legacy"
  | "invalid"
  | "error";

const CATEGORY_COPY: Record<
  EmailUnsubscribeCategory,
  {
    badge: string;
    heading: string;
    description: string;
    doneHeading: string;
    doneDescription: string;
    manageLabel: string;
  }
> = {
  activity: {
    badge: "Activity emails",
    heading: "Pause Hussh One activity emails?",
    description:
      "You will stop receiving inbox status updates when your specialists finish a task or pause for approval. Your private agent and account stay active.",
    doneHeading: "Activity emails are paused",
    doneDescription:
      "We turned off activity emails for this choice. Whenever you want them back on, you can re-enable them in one tap inside your Hussh One account.",
    manageLabel: "Manage or re-subscribe in Hussh One",
  },
  updates: {
    badge: "Hussh One updates",
    heading: "Unsubscribe from Hussh One email updates?",
    description:
      "You will stop receiving optional workflow guides, tips, and product updates. Essential security notices for your account remain unaffected.",
    doneHeading: "You are unsubscribed",
    doneDescription:
      "Optional Hussh One email updates are now off for this address. You can subscribe again or change frequency anytime in your Hussh One account.",
    manageLabel: "Manage or subscribe again in Hussh One",
  },
  welcome: {
    badge: "Hussh One emails",
    heading: "Pause optional follow-up emails from Hussh One?",
    description:
      "Confirm below to opt out of optional Hussh One product updates and tips. Essential account security notices stay active.",
    doneHeading: "Preferences updated",
    doneDescription:
      "Optional follow-up emails are turned off for your Hussh One account. You can update your email choices anytime in Account settings.",
    manageLabel: "Open email preferences in Hussh One",
  },
  lifecycle_tier3: {
    badge: "Action reminders",
    heading: "Pause Hussh One action reminders?",
    description:
      "You will stop receiving email reminders for pending requests, approvals, and expiring holds. Essential account security notices stay active.",
    doneHeading: "Action reminders are paused",
    doneDescription:
      "Pending request and approval reminder emails are now off for your Hussh One account. You can re-enable them anytime in Account settings.",
    manageLabel: "Open email preferences in Hussh One",
  },
  lifecycle_tier4: {
    badge: "Helpful nudges & guides",
    heading: "Pause Hussh One nudges and guides?",
    description:
      "You will stop receiving post-visit rating prompts, paused-task reminders, and specialist discovery guides. Pending action reminders and security notices stay unaffected.",
    doneHeading: "Nudges and guides are paused",
    doneDescription:
      "Optional nudges, post-visit prompts, and discovery guides are now off for your Hussh One account. You can turn them back on anytime in Account settings.",
    manageLabel: "Open email preferences in Hussh One",
  },
  lifecycle: {
    badge: "Hussh One reminders",
    heading: "Pause Hussh One reminder emails?",
    description:
      "Confirm below to turn off these optional Hussh One reminder emails. Essential account security notices remain active.",
    doneHeading: "Reminder emails are paused",
    doneDescription:
      "Your Hussh One reminder email preference has been updated. You can review or re-enable categories anytime in Account settings.",
    manageLabel: "Open email preferences in Hussh One",
  },
  preview: {
    badge: "UAT preview",
    heading: "Previewing Hussh One one-click unsubscribe",
    description:
      "This preview link verifies the One-domain unsubscribe and re-subscribe flow without changing real customer preferences.",
    doneHeading: "Preview unsubscribe confirmed",
    doneDescription:
      "Your One-domain unsubscribe confirmation worked end to end. Use the button below to test the live email preference controls in Hussh One.",
    manageLabel: "Open email preferences in Hussh One",
  },
};

export default function EmailUnsubscribePageClient() {
  const params = useParams<{ token?: string }>();
  const token = useMemo(() => String(params?.token || "").trim(), [params?.token]);

  const [status, setStatus] = useState<PageStatus>("loading");
  const [category, setCategory] = useState<EmailUnsubscribeCategory>("updates");
  const [manageHref, setManageHref] = useState<string>(
    manageHrefForCategory("updates"),
  );
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      setStatus("loading");
      const inspected = await EmailUnsubscribeService.inspectToken(token);
      if (cancelled) return;
      if (inspected.state === "legacy") {
        setManageHref(inspected.manageHref);
        setStatus("legacy");
        return;
      }
      if (inspected.state === "invalid") {
        setStatus("invalid");
        return;
      }
      if (inspected.state === "unavailable") {
        setStatus("error");
        return;
      }
      setCategory(inspected.category);
      setManageHref(inspected.manageHref);
      setStatus("ready");
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [token, reloadKey]);

  const handleConfirm = useCallback(async () => {
    setStatus("submitting");
    const result = await EmailUnsubscribeService.confirmUnsubscribe(token);
    if (result.state === "unsubscribed") {
      setCategory(result.category);
      setManageHref(result.manageHref);
      setStatus("done");
      return;
    }
    if (result.state === "legacy") {
      setManageHref(result.manageHref);
      setStatus("legacy");
      return;
    }
    if (result.state === "invalid") {
      setStatus("invalid");
      return;
    }
    setStatus("error");
  }, [token]);

  const handleRetry = useCallback(() => {
    setReloadKey((current) => current + 1);
  }, []);

  const copy = CATEGORY_COPY[category];
  const actionButtonClass =
    "h-auto min-h-11 w-full whitespace-normal rounded-full px-5 py-2.5 text-center leading-5";

  return (
    <main className="flex min-h-[100dvh] flex-col justify-center bg-background text-foreground">
      <AppPageShell
        as="div"
        width="narrow"
        fitContent
        className="pt-[max(env(safe-area-inset-top),2.5rem)] pb-[max(env(safe-area-inset-bottom),2.5rem)]"
      >
        <AppPageContentRegion>
          <div className="mx-auto flex w-full max-w-[460px] flex-col items-center">
            <Link
              href="/one"
              className="mb-6 inline-flex items-center gap-2.5 rounded-full px-2 py-1 text-foreground transition-opacity hover:opacity-80"
            >
              <HushhMark aria-hidden="true" className="size-7" />
              <span className="font-[family-name:var(--font-app-display)] text-sm font-semibold tracking-tight">
                Hussh One
              </span>
            </Link>

            <section
              aria-live="polite"
              className="w-full overflow-hidden rounded-3xl border border-border/70 bg-[color:var(--app-card-surface-default-solid)] p-6 shadow-[var(--shadow-sm)] sm:p-8"
            >
              {status === "loading" ? (
                <div className="flex flex-col items-center space-y-3 py-4 text-center" role="status">
                  <div className="flex size-12 items-center justify-center rounded-2xl bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent)]">
                    <Mail className="size-5" aria-hidden="true" />
                  </div>
                  <h1 className="font-[family-name:var(--font-app-display)] text-xl font-semibold tracking-tight text-balance sm:text-2xl">
                    Checking your email link…
                  </h1>
                  <p className="max-w-xs text-sm leading-6 text-[color:var(--app-secondary-label)] text-pretty">
                    One moment while we load your Hussh One email preference.
                  </p>
                </div>
              ) : null}

              {(status === "ready" || status === "submitting") ? (
                <div className="flex flex-col items-center space-y-5 text-center">
                  <div className="flex flex-col items-center gap-3">
                    <div
                      className="flex size-12 shrink-0 items-center justify-center rounded-2xl bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent)]"
                      aria-hidden="true"
                    >
                      <Mail className="size-5" />
                    </div>
                    <span className="inline-flex items-center rounded-full border border-border/70 bg-muted/40 px-3 py-1 text-xs font-medium text-[color:var(--app-secondary-label)]">
                      {copy.badge}
                    </span>
                  </div>

                  <div className="space-y-2">
                    <h1 className="font-[family-name:var(--font-app-display)] text-[22px] font-semibold leading-snug tracking-tight text-balance sm:text-2xl">
                      {copy.heading}
                    </h1>
                    <p className="text-sm leading-6 text-[color:var(--app-secondary-label)] text-pretty">
                      {copy.description}
                    </p>
                  </div>

                  <div className="flex w-full flex-col gap-2.5 pt-2">
                    <Button
                      type="button"
                      className={actionButtonClass}
                      disabled={status === "submitting"}
                      onClick={() => void handleConfirm()}
                    >
                      {status === "submitting"
                        ? "Updating preference…"
                        : "Unsubscribe in one click"}
                    </Button>
                    <Button
                      asChild
                      variant="outline"
                      className={actionButtonClass}
                    >
                      <Link href={manageHref}>{copy.manageLabel}</Link>
                    </Button>
                  </div>
                </div>
              ) : null}

              {status === "done" ? (
                <div className="flex flex-col items-center space-y-5 text-center">
                  <div className="flex flex-col items-center gap-3">
                    <div
                      className="flex size-12 shrink-0 items-center justify-center rounded-2xl bg-emerald-500/12 text-emerald-600 dark:text-emerald-400"
                      aria-hidden="true"
                    >
                      <Check className="size-5" />
                    </div>
                    <span className="inline-flex items-center rounded-full border border-border/70 bg-muted/40 px-3 py-1 text-xs font-medium text-[color:var(--app-secondary-label)]">
                      {copy.badge}
                    </span>
                  </div>

                  <div className="space-y-2">
                    <h1 className="font-[family-name:var(--font-app-display)] text-[22px] font-semibold leading-snug tracking-tight text-balance sm:text-2xl">
                      {copy.doneHeading}
                    </h1>
                    <p className="text-sm leading-6 text-[color:var(--app-secondary-label)] text-pretty">
                      {copy.doneDescription}
                    </p>
                  </div>

                  <div className="flex w-full flex-col gap-2.5 pt-2">
                    <Button asChild className={actionButtonClass}>
                      <Link href={manageHref}>{copy.manageLabel}</Link>
                    </Button>
                    <Button
                      asChild
                      variant="outline"
                      className={actionButtonClass}
                    >
                      <Link href="/one">Open Hussh One</Link>
                    </Button>
                  </div>
                </div>
              ) : null}

              {status === "legacy" ? (
                <div className="flex flex-col items-center space-y-5 text-center">
                  <div
                    className="flex size-12 items-center justify-center rounded-2xl bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent)]"
                    aria-hidden="true"
                  >
                    <Mail className="size-5" />
                  </div>
                  <div className="space-y-2">
                    <h1 className="font-[family-name:var(--font-app-display)] text-[22px] font-semibold leading-snug tracking-tight text-balance sm:text-2xl">
                      Manage email updates in your account
                    </h1>
                    <p className="text-sm leading-6 text-[color:var(--app-secondary-label)] text-pretty">
                      This older email link needs an account check. Sign in to review or turn off your current email updates.
                    </p>
                  </div>
                  <div className="w-full pt-2">
                    <Button asChild className={actionButtonClass}>
                      <Link href={manageHref}>
                        Manage email preferences in Hussh One
                      </Link>
                    </Button>
                  </div>
                </div>
              ) : null}

              {status === "invalid" ? (
                <div className="flex flex-col items-center space-y-5 text-center">
                  <div
                    className="flex size-12 items-center justify-center rounded-2xl bg-amber-500/12 text-amber-600 dark:text-amber-400"
                    aria-hidden="true"
                  >
                    <AlertTriangle className="size-5" />
                  </div>
                  <div className="space-y-2">
                    <h1 className="font-[family-name:var(--font-app-display)] text-[22px] font-semibold leading-snug tracking-tight text-balance sm:text-2xl">
                      This unsubscribe link is invalid or expired
                    </h1>
                    <p className="text-sm leading-6 text-[color:var(--app-secondary-label)] text-pretty">
                      You can still review, subscribe, or turn off email updates anytime inside your Hussh One account settings.
                    </p>
                  </div>
                  <div className="w-full pt-2">
                    <Button asChild className={actionButtonClass}>
                      <Link href="/one/profile/account#email-updates">
                        Manage email preferences in Hussh One
                      </Link>
                    </Button>
                  </div>
                </div>
              ) : null}

              {status === "error" ? (
                <div className="flex flex-col items-center space-y-5 text-center">
                  <div
                    className="flex size-12 items-center justify-center rounded-2xl bg-amber-500/12 text-amber-600 dark:text-amber-400"
                    aria-hidden="true"
                  >
                    <AlertTriangle className="size-5" />
                  </div>
                  <div className="space-y-2">
                    <h1 className="font-[family-name:var(--font-app-display)] text-[22px] font-semibold leading-snug tracking-tight text-balance sm:text-2xl">
                      We could not update your preference right now
                    </h1>
                    <p className="text-sm leading-6 text-[color:var(--app-secondary-label)] text-pretty">
                      Please try again in a moment, or open your Hussh One account settings directly.
                    </p>
                  </div>
                  <div className="flex w-full flex-col gap-2.5 pt-2">
                    <Button
                      type="button"
                      className={actionButtonClass}
                      onClick={handleRetry}
                    >
                      <RefreshCw className="mr-2 size-4 shrink-0" aria-hidden="true" />
                      Try again
                    </Button>
                    <Button asChild variant="outline" className={actionButtonClass}>
                      <Link href={manageHref}>Open Hussh One settings</Link>
                    </Button>
                  </div>
                </div>
              ) : null}
            </section>

            <footer className="mt-6 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-xs text-[color:var(--app-secondary-label)]">
              <span>Hussh One</span>
              <span aria-hidden="true">·</span>
              <Link
                href="/privacy"
                className="transition-colors hover:text-foreground"
              >
                Privacy
              </Link>
              <span aria-hidden="true">·</span>
              <Link
                href="/one"
                className="transition-colors hover:text-foreground"
              >
                Open app
              </Link>
            </footer>
          </div>
        </AppPageContentRegion>
      </AppPageShell>
    </main>
  );
}
