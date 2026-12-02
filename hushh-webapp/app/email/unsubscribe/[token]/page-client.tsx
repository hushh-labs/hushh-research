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

  return (
    <main className="min-h-[100dvh] bg-background text-foreground">
      <AppPageShell
        as="div"
        width="agent"
        fitContent
        className="pt-[max(env(safe-area-inset-top),var(--page-inline-gutter-standard))] pb-12"
      >
        <AppPageContentRegion>
          <div className="mx-auto w-full max-w-lg space-y-5 rounded-[var(--app-card-radius-standard)] border border-border/70 bg-[color:var(--app-card-surface-default-solid)] p-6 shadow-[var(--shadow-xs)] sm:p-8">
            {status === "loading" ? (
              <div className="space-y-3 py-4 text-center" role="status">
                <div className="mx-auto flex size-12 items-center justify-center rounded-2xl bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent)]">
                  <Mail className="size-5" aria-hidden="true" />
                </div>
                <h1 className="font-[family-name:var(--font-app-display)] text-2xl font-semibold tracking-tight">
                  Checking your email link…
                </h1>
                <p className="text-sm leading-6 text-[color:var(--app-secondary-label)]">
                  One moment while we load your Hussh One email preference.
                </p>
              </div>
            ) : null}

            {(status === "ready" || status === "submitting") ? (
              <div className="space-y-5">
                <div className="flex items-center gap-3">
                  <div
                    className="flex size-11 shrink-0 items-center justify-center rounded-2xl bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent)]"
                    aria-hidden="true"
                  >
                    <Mail className="size-5" />
                  </div>
                  <span className="inline-flex items-center rounded-full border border-border/70 px-3 py-1 text-xs font-medium text-[color:var(--app-secondary-label)]">
                    {copy.badge}
                  </span>
                </div>

                <div className="space-y-2">
                  <h1 className="font-[family-name:var(--font-app-display)] text-2xl font-semibold leading-8 tracking-tight sm:text-[28px] sm:leading-9">
                    {copy.heading}
                  </h1>
                  <p className="text-sm leading-6 text-[color:var(--app-secondary-label)]">
                    {copy.description}
                  </p>
                </div>

                <div className="flex flex-col gap-3 pt-1 sm:flex-row sm:items-center">
                  <Button
                    type="button"
                    className="min-h-11 w-full sm:w-auto sm:px-6"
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
                    className="min-h-11 w-full sm:w-auto"
                  >
                    <Link href={manageHref}>{copy.manageLabel}</Link>
                  </Button>
                </div>
              </div>
            ) : null}

            {status === "done" ? (
              <div className="space-y-5">
                <div className="flex items-center gap-3">
                  <div
                    className="flex size-11 shrink-0 items-center justify-center rounded-2xl bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent)]"
                    aria-hidden="true"
                  >
                    <Check className="size-5" />
                  </div>
                  <span className="inline-flex items-center rounded-full border border-border/70 px-3 py-1 text-xs font-medium text-[color:var(--app-secondary-label)]">
                    {copy.badge}
                  </span>
                </div>

                <div className="space-y-2">
                  <h1 className="font-[family-name:var(--font-app-display)] text-2xl font-semibold leading-8 tracking-tight sm:text-[28px] sm:leading-9">
                    {copy.doneHeading}
                  </h1>
                  <p className="text-sm leading-6 text-[color:var(--app-secondary-label)]">
                    {copy.doneDescription}
                  </p>
                </div>

                <div className="flex flex-col gap-3 pt-1 sm:flex-row sm:items-center">
                  <Button asChild className="min-h-11 w-full sm:w-auto sm:px-6">
                    <Link href={manageHref}>{copy.manageLabel}</Link>
                  </Button>
                  <Button
                    asChild
                    variant="outline"
                    className="min-h-11 w-full sm:w-auto"
                  >
                    <Link href="/one">Open Hussh One</Link>
                  </Button>
                </div>
              </div>
            ) : null}

            {status === "legacy" ? (
              <div className="space-y-4 text-center">
                <div
                  className="mx-auto flex size-12 items-center justify-center rounded-2xl bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent)]"
                  aria-hidden="true"
                >
                  <Mail className="size-5" />
                </div>
                <h1 className="font-[family-name:var(--font-app-display)] text-2xl font-semibold tracking-tight">
                  Manage email updates in your account
                </h1>
                <p className="text-sm leading-6 text-[color:var(--app-secondary-label)]">
                  This older email link needs an account check. Sign in to review or turn off your current email updates.
                </p>
                <div className="pt-1">
                  <Button asChild className="min-h-11 px-6">
                    <Link href={manageHref}>
                      Manage email preferences in Hussh One
                    </Link>
                  </Button>
                </div>
              </div>
            ) : null}

            {status === "invalid" ? (
              <div className="space-y-4 text-center">
                <div
                  className="mx-auto flex size-12 items-center justify-center rounded-2xl bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent)]"
                  aria-hidden="true"
                >
                  <AlertTriangle className="size-5" />
                </div>
                <h1 className="font-[family-name:var(--font-app-display)] text-2xl font-semibold tracking-tight">
                  This unsubscribe link is invalid or expired
                </h1>
                <p className="text-sm leading-6 text-[color:var(--app-secondary-label)]">
                  You can still review, subscribe, or turn off email updates anytime inside your Hussh One account settings.
                </p>
                <div className="pt-1">
                  <Button asChild className="min-h-11 px-6">
                    <Link href="/one/profile/account#email-updates">
                      Manage email preferences in Hussh One
                    </Link>
                  </Button>
                </div>
              </div>
            ) : null}

            {status === "error" ? (
              <div className="space-y-4 text-center">
                <div
                  className="mx-auto flex size-12 items-center justify-center rounded-2xl bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent)]"
                  aria-hidden="true"
                >
                  <AlertTriangle className="size-5" />
                </div>
                <h1 className="font-[family-name:var(--font-app-display)] text-2xl font-semibold tracking-tight">
                  We could not update your preference right now
                </h1>
                <p className="text-sm leading-6 text-[color:var(--app-secondary-label)]">
                  Please try again in a moment, or open your Hussh One account settings directly.
                </p>
                <div className="flex flex-col justify-center gap-3 pt-1 sm:flex-row">
                  <Button
                    type="button"
                    className="min-h-11 px-5"
                    onClick={handleRetry}
                  >
                    <RefreshCw className="mr-2 size-4" aria-hidden="true" />
                    Try again
                  </Button>
                  <Button asChild variant="outline" className="min-h-11 px-5">
                    <Link href={manageHref}>Open Hussh One settings</Link>
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
        </AppPageContentRegion>
      </AppPageShell>
    </main>
  );
}
