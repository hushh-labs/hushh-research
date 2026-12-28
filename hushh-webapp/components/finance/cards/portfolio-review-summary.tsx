import { Card, CardContent } from "@hushh/morphy/ui/card";
import { formatImportNumber } from "@/lib/finance/import/extraction-progress";

interface PortfolioReviewSummaryProps {
  totalValue?: string;
  unrealizedGainLoss?: string;
  holdingCount: number;
  nonCashHoldingCount?: number;
  hasCashPosition?: boolean;
  riskBucket: string;
  cashBalance?: string;
  loading?: boolean;
  gainLossAvailable?: boolean;
  gainLossCoveredCount?: number;
  gainLossEligibleCount?: number;
  preview?: { totalValue?: number | null; cashBalance?: number | null; positionsFound?: number; currency?: string | null };
}

function formatInvestorRiskLabel(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return "";
  if (normalized === "conservative" || normalized === "careful") return "Careful";
  if (normalized === "moderate" || normalized === "balanced") return "Balanced";
  if (normalized === "aggressive" || normalized === "growth" || normalized === "growth-oriented") {
    return "Growth-oriented";
  }
  return raw;
}

export function PortfolioReviewSummary({
  totalValue,
  unrealizedGainLoss,
  holdingCount,
  nonCashHoldingCount,
  hasCashPosition,
  riskBucket,
  cashBalance,
  loading = false,
  gainLossAvailable = true,
  gainLossCoveredCount,
  gainLossEligibleCount,
  preview,
}: PortfolioReviewSummaryProps) {
  const partialCoverageNote =
    typeof gainLossCoveredCount === "number" &&
    typeof gainLossEligibleCount === "number" &&
    gainLossCoveredCount > 0 &&
    gainLossEligibleCount > gainLossCoveredCount
      ? ` (covers ${gainLossCoveredCount} of ${gainLossEligibleCount} investments)`
      : "";
  const positionCountText =
    typeof nonCashHoldingCount === "number" && hasCashPosition && nonCashHoldingCount < holdingCount
      ? `${nonCashHoldingCount.toLocaleString()} + cash`
      : holdingCount.toLocaleString();
  const facts = [
    { label: "Portfolio value", value: totalValue, partial: formatImportNumber(preview?.totalValue, preview?.currency) },
    { label: loading && preview ? "Positions found" : "Positions", value: positionCountText, partial: preview?.positionsFound?.toLocaleString() },
    { label: "Cash", value: cashBalance, partial: formatImportNumber(preview?.cashBalance, preview?.currency) },
    { label: "Investing style", value: formatInvestorRiskLabel(riskBucket), className: "" },
  ];
  return (
    <Card variant="none" preset="surface">
      <CardContent className="p-4">
        <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-4">
          {facts.map(({ label, value, className, partial }) => (
            <div key={label} className="min-w-0 space-y-0.5">
              <dt className="ui-text-row-description text-muted-foreground">{label}</dt>
              <dd className={"min-h-5 ui-text-row-label-emphasized break-words tabular-nums " + (className ?? "")}>
                {loading && partial == null ? <span aria-hidden="true" className="my-1 block h-3.5 w-16 rounded bg-muted motion-safe:animate-pulse" /> : <span className="motion-step-enter">{loading ? partial : value}</span>}
              </dd>
            </div>
          ))}
        </dl>
        {
          <p className="ui-text-row-description mt-3 border-t border-border pt-2 text-muted-foreground">
            {loading ? <span aria-hidden="true" className="block h-4 w-40 rounded bg-muted motion-safe:animate-pulse" /> : <span className="motion-step-enter">{gainLossAvailable ? `${unrealizedGainLoss} unrealized gain / loss${partialCoverageNote}` : "Unrealized gain / loss not supplied"}</span>}
          </p>
        }
      </CardContent>
    </Card>
  );
}
