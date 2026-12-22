"use client";

import { useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";

import { AppPageShell } from "@/components/app-ui/app-page-shell";
import { FullscreenFlowShell } from "@/components/app-ui/fullscreen-flow-shell";
import { HushhLoader } from "@/components/app-ui/hushh-loader";
import { BodyText, PageTitle, SupportingText } from "@/components/app-ui/typography";
import { useKaiPlacement } from "@/lib/finance/finance-placement";
import { useAuth } from "@/lib/firebase/auth-context";
import { Button } from "@hushh/morphy/ui/button";
import { resolveAppRouteLayoutMode } from "@/lib/navigation/app-route-layout";
import { KAI_MARKET_PATH } from "@/lib/navigation/routes";

/**
 * Kai renders only for a Shared owner. Everyone else sees, plainly, that Kai is
 * coming to their own agent, and no Kai route is ever called on the hub for them.
 */
export function KaiPrivateAgentGate({ children }: { children: ReactNode }) {
  const { user, loading, accountPrincipal } = useAuth();
  const pathname = usePathname();
  const [attempt, setAttempt] = useState(0);
  const principal = !loading && accountPrincipal?.firebaseUid === user?.uid
    ? accountPrincipal : null;
  const placement = useKaiPlacement(principal, attempt);
  if (placement === "available") return <>{children}</>;
  if (placement === "checking") return <HushhLoader label="Opening Finance…" />;

  const fallback = (
    <section
      className="mx-auto flex max-w-[560px] flex-col gap-3 px-4 py-6 text-center"
      data-kai-placement={placement}
      aria-live="polite"
    >
      {placement === "private" ? (
        <>
          <PageTitle>Finance is coming to your agent</PageTitle>
          <BodyText>
            Your agent runs privately, so Finance will run inside it too. Your finance questions
            and holdings will stay with your agent and never pass through Hussh.
          </BodyText>
          <SupportingText>Finance will be available on your agent soon.</SupportingText>
        </>
      ) : (
        <>
          <PageTitle>Finance could not check where your agent runs</PageTitle>
          <BodyText>Try again in a moment.</BodyText>
          <div>
            <Button onClick={() => setAttempt((value) => value + 1)}>Try again</Button>
          </div>
        </>
      )}
    </section>
  );
  return resolveAppRouteLayoutMode(pathname ?? KAI_MARKET_PATH) === "flow"
    ? <FullscreenFlowShell width="agent">{fallback}</FullscreenFlowShell>
    : <AppPageShell width="agent" headerContentSpacing="compact">{fallback}</AppPageShell>;
}
