"use client";

import { useRef, type ReactNode } from "react";
import { usePathname } from "next/navigation";

import {
  AppPageContentRegion,
  AppPageHeaderRegion,
  AppPageShell,
  type AppPageShellWidth,
} from "@/components/app-ui/app-page-shell";
import { PageHeader } from "@/components/app-ui/page-sections";
import { SurfaceStack } from "@/components/app-ui/surfaces";
import { cn } from "@/lib/utils";
import { ROUTES, normalizeStaticExportPathname } from "@/lib/navigation/routes";

export function PkmSettingsShell({
  title,
  description,
  eyebrow,
  actions,
  innerClassName,
  shellWidth = "agent",
  titleRole = "page",
  titleVisuallyHidden = false,
  tightTopExtension = false,
  children,
}: {
  title: string;
  description?: string;
  eyebrow?: string;
  /** Keeps a semantic heading available without drawing it in a focused subroute. */
  titleVisuallyHidden?: boolean;
  /** Pulls the shell up when the route pins tabs in TopBarRouteExtension. */
  tightTopExtension?: boolean;
  actions?: ReactNode;
  innerClassName?: string;
  shellWidth?: AppPageShellWidth;
  titleRole?: "page" | "agent";
  children: ReactNode;
}) {
  const pathname = normalizeStaticExportPathname(usePathname() ?? "/");
  const shellRef = useRef<HTMLDivElement | null>(null);
  const visuallyHiddenOnlyHeader =
    titleVisuallyHidden && !eyebrow && !description && !actions;

  return (
    <AppPageShell
      as="div"
      width={shellWidth}
      headerContentSpacing={titleRole === "agent" ? "compact" : "standard"}
      data-top-extension-tight={tightTopExtension ? "true" : undefined}
    >
      {visuallyHiddenOnlyHeader ? (
        <h1 className="sr-only">{title}</h1>
      ) : (
        <AppPageHeaderRegion>
          <div className={cn("w-full", innerClassName)}>
            <PageHeader
              eyebrow={eyebrow}
              title={title}
              titleRole={titleRole}
              titleVisuallyHidden={titleVisuallyHidden}
              description={description}
              actions={actions}
            />
          </div>
        </AppPageHeaderRegion>
      )}

      <AppPageContentRegion>
        <div ref={shellRef} className={cn("w-full space-y-4", innerClassName)}>
          <div data-pkm-detail-panel="true" data-pkm-workspace={pathname === ROUTES.PKM || pathname?.startsWith(`${ROUTES.PKM}/`) ? "true" : undefined}>
            <SurfaceStack compact>{children}</SurfaceStack>
          </div>
        </div>
      </AppPageContentRegion>
    </AppPageShell>
  );
}
