"use client";

import { useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { Search } from "@/components/icons";
import { FinanceSharingHistoryAction } from "@/components/finance/sharing/finance-sharing-history-action";
import { mapPortfolioToDashboardViewModel } from "@/components/finance/views/dashboard-data-mapper";
import { inferPortfolioBehaviorPersona } from "@/lib/finance/investing-persona";
import type { AdvisorPersonaKind, AdvisorPortfolioSignals } from "@/lib/advisor-review/persona-ranking";
import { useFinanceShareContext } from "@/lib/finance-sharing/use-finance-share-context";
import type { FinanceSource } from "@/lib/finance-sharing/contract";
import { KaiFinancialResourceService } from "@/lib/finance/finance-financial-resource";
import type { FinanceShareContext } from "@/lib/services/finance-sharing-service";
import { Button } from "@hushh/morphy/ui/button";

const FinanceShareFlow = dynamic(() =>
  import("@/components/finance/sharing/finance-share-flow").then(module => module.FinanceShareFlow),
);
const AdvisorRequestFlow = dynamic(() =>
  import("@/components/finance/advisor/advisor-request-flow").then(module => module.AdvisorRequestFlow),
);
const AdvisorWorkspace = dynamic(() =>
  import("@/components/finance/advisor/advisor-workspace").then(module => module.AdvisorWorkspace),
);

export function FinanceShareProposal({ audience }: { audience: "connection" | "verified_advisor" | "received" }) {
  if (audience === "received") {
    return <FinanceSharingHistoryAction label="Open received Finance" hasPortfolio={false} />;
  }
  return <SendPortfolioProposal audience={audience} />;
}

function SendPortfolioProposal({ audience }: { audience: "connection" | "verified_advisor" }) {
  const { capture, ready, session } = useFinanceShareContext();
  return <ShareEntry key={session} capture={capture} ready={ready} audience={audience} />;
}

function ShareEntry({
  capture, ready, audience,
}: Pick<ReturnType<typeof useFinanceShareContext>, "capture" | "ready"> & {
  audience: "connection" | "verified_advisor";
}) {
  const generation = useRef(0);
  const pending = useRef(false);
  const [loading, setLoading] = useState(false);
  const [findingAdvisor, setFindingAdvisor] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [opened, setOpened] = useState<{
    model: ReturnType<typeof mapPortfolioToDashboardViewModel>;
    source: FinanceSource;
  } | null>(null);
  const [advisorMatch, setAdvisorMatch] = useState<{
    context: FinanceShareContext;
    source: FinanceSource;
    persona: AdvisorPersonaKind | null;
    portfolioSignals?: AdvisorPortfolioSignals;
  } | null>(null);
  const [activeRequestId, setActiveRequestId] = useState<{
    id: string;
    context: FinanceShareContext;
  } | null>(null);
  useEffect(() => () => { generation.current += 1; }, []);

  async function openShare() {
    const context = capture();
    if (!ready || !context?.isCurrent() || pending.current) return;
    const request = ++generation.current;
    const current = () => generation.current === request && context.isCurrent();
    pending.current = true;
    setError(null);
    setLoading(true);
    try {
      const saved = await KaiFinancialResourceService.readForAnswer(context, current);
      if (!current()) return;
      const resource = saved?.resource;
      if (!saved?.isCurrent() || !resource?.activePortfolio) {
        setError("Add a portfolio before sharing.");
        return;
      }
      const kind = resource.activeSource;
      setOpened({
        model: mapPortfolioToDashboardViewModel(resource.activePortfolio),
        source: { kind, snapshotId: kind === "statement" ? resource.activeStatementSnapshotId : null },
      });
    } catch {
      if (current()) setError("Couldn’t open portfolio sharing. Try again.");
    } finally {
      if (generation.current === request) {
        pending.current = false;
        setLoading(false);
      }
    }
  }

  async function openAdvisorDiscovery() {
    const context = capture();
    if (!ready || !context?.isCurrent() || pending.current) return;
    const request = ++generation.current;
    const current = () => generation.current === request && context.isCurrent();
    pending.current = true;
    setError(null);
    setFindingAdvisor(true);
    try {
      const saved = await KaiFinancialResourceService.readForAnswer(context, current);
      if (!current()) return;
      const resource = saved?.resource;
      if (!saved?.isCurrent() || !resource?.activePortfolio) {
        setError("Add a portfolio before matching with an advisor.");
        return;
      }
      const kind = resource.activeSource;
      const source: FinanceSource = {
        kind,
        snapshotId: kind === "statement" ? resource.activeStatementSnapshotId : null,
      };
      const model = mapPortfolioToDashboardViewModel(resource.activePortfolio);
      const inferred = inferPortfolioBehaviorPersona(model);
      const nonCash = model.canonicalModel.positions.filter(
        (pos) => !pos.isCashEquivalent && pos.marketValue > 0,
      );
      const losingCount = nonCash.filter((pos) => (pos.gainLoss ?? 0) < 0).length;
      setAdvisorMatch({
        context,
        source,
        persona: inferred?.kind ?? "balanced",
        portfolioSignals: inferred
          ? {
              equityPct: inferred.equityPct,
              largestWeightPct: inferred.largestPositionPct,
              losingCount,
            }
          : undefined,
      });
    } catch {
      if (current()) setError("Couldn’t open advisor discovery right now. Try again.");
    } finally {
      if (generation.current === request) {
        pending.current = false;
        setFindingAdvisor(false);
      }
    }
  }

  const verifiedAdvisorsOnly = audience === "verified_advisor";
  return (
    <div className="space-y-2.5">
      <div className="space-y-0.5">
        <p className="ui-text-row-label-emphasized">
          {verifiedAdvisorsOnly ? "Find & connect with a verified advisor" : "Share portfolio"}
        </p>
        {verifiedAdvisorsOnly ? (
          <p className="ui-text-row-description text-muted-foreground">
            Browse verified advisors across your connections, nearby by ZIP or location, or get personalized recommendations right from Chat.
          </p>
        ) : null}
      </div>
      {ready ? (
        <div className="flex flex-wrap items-center gap-2">
          {verifiedAdvisorsOnly ? (
            <Button
              type="button"
              size="standard"
              variant="blue"
              disabled={findingAdvisor || loading}
              onClick={() => void openAdvisorDiscovery()}
            >
              <Search aria-hidden="true" className="size-4" />
              {findingAdvisor ? "Opening advisors…" : "Find & recommend advisor"}
            </Button>
          ) : null}
          <Button
            type="button"
            size="standard"
            variant={verifiedAdvisorsOnly ? "muted" : "blue"}
            disabled={loading || findingAdvisor}
            onClick={() => void openShare()}
          >
            {loading ? "Opening portfolio…" : verifiedAdvisorsOnly ? "Choose a verified advisor" : "Choose connections"}
          </Button>
          <FinanceSharingHistoryAction label="Manage sharing" hasPortfolio={false} />
        </div>
      ) : <p className="ui-text-row-description">Unlock your vault to {verifiedAdvisorsOnly ? "match with or share a portfolio with an advisor" : "share a portfolio"}.</p>}
      {error ? <p role="status" className="ui-text-row-description">{error}</p> : null}
      {opened && ready ? (
        <FinanceShareFlow {...opened} open requireActiveSource verifiedAdvisorsOnly={verifiedAdvisorsOnly}
          onOpenChange={open => { if (!open) setOpened(null); }} />
      ) : null}
      {advisorMatch && ready ? (
        <AdvisorRequestFlow
          context={advisorMatch.context}
          source={advisorMatch.source}
          persona={advisorMatch.persona}
          portfolioSignals={advisorMatch.portfolioSignals}
          onClose={() => setAdvisorMatch(null)}
          onSent={(requestId) => {
            const ctx = advisorMatch.context;
            setAdvisorMatch(null);
            setActiveRequestId({ id: requestId, context: ctx });
          }}
        />
      ) : null}
      {activeRequestId && ready ? (
        <AdvisorWorkspace
          id={activeRequestId.id}
          context={activeRequestId.context}
          onClose={() => setActiveRequestId(null)}
        />
      ) : null}
    </div>
  );
}
