"use client";

import { ArrowRight } from "@/components/icons";
import Link from "next/link";

import { SurfaceCard, SurfaceCardContent } from "@/components/app-ui/surfaces";
import { Button } from "@/lib/morphy-ux/button";
import { Icon } from "@/lib/morphy-ux/ui";
import { buildKaiMarketRoute, ROUTES } from "@/lib/navigation/routes";

interface ConnectPortfolioCtaProps {
  onDismiss?: () => void;
}

export function ConnectPortfolioCta({ onDismiss }: ConnectPortfolioCtaProps = {}) {
  return (
    <SurfaceCard accent="emerald">
      <SurfaceCardContent className="space-y-4 p-6 text-center">
        <div className="space-y-2">
          <h3 className="ui-text-section-label">
            See insights tailored to your portfolio
          </h3>
          <p className="ui-text-row-description">
            Unlock personalized analysis and real-time alerts.
          </p>
        </div>

        <Button
          size="lg"
          fullWidth
          asChild
          showRipple
        >
          <Link href={ROUTES.KAI_IMPORT}>
            Connect Portfolio
            <Icon icon={ArrowRight} size="md" className="ml-2" />
          </Link>
        </Button>

        {onDismiss ? (
          <Button
            type="button"
            variant="link"
            effect="fill"
            size="sm"
            fullWidth
            showRipple={false}
            onClick={onDismiss}
          >
            Or continue exploring
          </Button>
        ) : (
          <Button
            variant="link"
            effect="fill"
            size="sm"
            fullWidth
            asChild
            showRipple={false}
          >
            <Link href={buildKaiMarketRoute("market")}>Or continue exploring</Link>
          </Button>
        )}
      </SurfaceCardContent>
    </SurfaceCard>
  );
}
