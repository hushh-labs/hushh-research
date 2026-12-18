// components/dashboard/dashboard-breadcrumb.tsx

"use client";

import { Fragment } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import { Home } from "@/components/icons";
import { Icon } from "@/lib/morphy-ux/ui";
import { KAI_MARKET_PATH, ROUTES } from "@/lib/navigation/routes";

const pathNameMap: Record<string, string> = {
  finance: "Finance",
  kai: "Finance",
  dashboard: "Dashboard",
  fashion: "Fashion",
  transactions: "Transactions",
  travel: "Travel",
  social: "Social Media",
  fitness: "Fitness",
  setup: "Setup",
  agent: "AI Agent",
};

export function DashboardBreadcrumb() {
  const pathname = usePathname();

  if (!pathname) return null;

  const segments = pathname.split("/").filter(Boolean);
  const kaiBaseSegments = pathname.startsWith(KAI_MARKET_PATH)
    ? KAI_MARKET_PATH.split("/").filter(Boolean)
    : ROUTES.LEGACY_KAI_HOME.split("/").filter(Boolean);
  const kaiSubSegments = segments.slice(kaiBaseSegments.length);

  // Always show at least Dashboard
  if (segments.length === 0) return null;

  // If on root kai, just show Kai
  if (pathname === KAI_MARKET_PATH || pathname === ROUTES.LEGACY_KAI_HOME) {
    return (
      <Breadcrumb>
        <BreadcrumbList className="flex items-center">
          <BreadcrumbItem>
            <BreadcrumbPage className="flex items-center gap-1">
              <Icon icon={Home} size="sm" />
              Finance
            </BreadcrumbPage>
          </BreadcrumbItem>
        </BreadcrumbList>
      </Breadcrumb>
    );
  }

  return (
    <Breadcrumb>
      <BreadcrumbList className="flex items-center">
        <BreadcrumbItem>
          <BreadcrumbLink asChild>
            <Link href={ROUTES.KAI_HOME} className="flex items-center gap-1">
              <Icon icon={Home} size="sm" />
              Finance
            </Link>
          </BreadcrumbLink>
        </BreadcrumbItem>

        {kaiSubSegments.map((segment, index) => {
          const isLast = index === kaiSubSegments.length - 1;
          const href = KAI_MARKET_PATH;
          const label =
            pathNameMap[segment] ||
            segment.charAt(0).toUpperCase() + segment.slice(1);

          return (
            <Fragment key={segment}>
              <BreadcrumbSeparator />
              <BreadcrumbItem>
                {isLast ? (
                  <BreadcrumbPage>{label}</BreadcrumbPage>
                ) : (
                  <BreadcrumbLink asChild>
                    <Link href={href}>{label}</Link>
                  </BreadcrumbLink>
                )}
              </BreadcrumbItem>
            </Fragment>
          );
        })}
      </BreadcrumbList>
    </Breadcrumb>
  );
}
