"use client";

import { ArrowLeft, Home, SearchX } from "@/components/icons";

import { PageTitle } from "@/components/app-ui/typography";
import { Button } from "@/components/ui/button";
import { Card } from "@hushh/morphy/ui/card";
import { BrandMark, Icon } from "@hushh/morphy/ui";
import { ROUTES } from "@/lib/navigation/routes";
import { requestInternalAppNavigation } from "@/lib/utils/browser-navigation";

export default function AppNotFoundPage() {
  const handleGoBack = () => {
    window.history.back();
  };

  const handleGoHome = () => {
    requestInternalAppNavigation({
      href: ROUTES.HOME,
      replace: true,
      scroll: false,
    });
  };

  return (
    <main className="flex min-h-[100dvh] flex-col items-center justify-center px-6 pb-[var(--app-screen-footer-pad)]">
      <div className="flex w-full max-w-[420px] flex-col items-center gap-4 text-center">
        <BrandMark
          size="sm"
          unframed
          className="h-9 w-9"
          markClassName="h-8 w-8"
        />
        <Card preset="default" effect="glass" glassAccent="soft" className="w-full">
          <div className="flex flex-col items-center gap-3.5">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[color:var(--app-card-surface-compact)] text-muted-foreground">
              <SearchX className="h-5 w-5" aria-hidden="true" />
            </div>
            <div className="space-y-1.5">
              <PageTitle className="text-one-title">Page not found</PageTitle>
              <p className="text-one-body text-muted-foreground">
                The page you&apos;re looking for doesn&apos;t exist or may have
                been moved.
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
              <Button variant="secondary" size="action" onClick={handleGoBack}>
                <Icon icon={ArrowLeft} size="sm" className="mr-1.5" />
                Go back
              </Button>
              <Button size="flow" onClick={handleGoHome}>
                <Icon icon={Home} size="sm" className="mr-1.5" />
                Go home
              </Button>
            </div>
          </div>
        </Card>
      </div>
    </main>
  );
}
