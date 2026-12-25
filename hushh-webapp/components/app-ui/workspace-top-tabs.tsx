"use client";

import { useMemo } from "react";
import { usePathname } from "next/navigation";

import { SegmentedTabs } from "@hushh/morphy/ui";
import { resolveWorkspaceTopTabs } from "@/lib/navigation/workspace-top-tabs";
import { requestInternalAppNavigation } from "@/lib/utils/browser-navigation";

export function WorkspaceTopTabs() {
  const pathname = usePathname();
  const tabSet = useMemo(() => resolveWorkspaceTopTabs(pathname), [pathname]);

  if (!tabSet) return null;

  return (
    <div
      data-slot="workspace-top-tabs"
      className="pointer-events-auto flex h-[var(--top-tabs-h)] min-w-0 items-center"
    >
      <SegmentedTabs
        ariaLabel={`${tabSet.label} navigation`}
        value={tabSet.activeId}
        onValueChange={(nextId) => {
          if (nextId === tabSet.activeId) return;
          const next = tabSet.tabs.find((tab) => tab.id === nextId);
          if (next) {
            requestInternalAppNavigation({
              href: next.href,
              scroll: true,
              source: "tap",
            });
          }
        }}
        options={tabSet.tabs.map((tab) => ({
          value: tab.id,
          label: tab.label,
        }))}
        className="w-full"
      />
    </div>
  );
}
