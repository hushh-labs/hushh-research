"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { PkmNaturalPanel } from "@/components/profile/pkm-natural-panel";
import { PkmSettingsShell } from "@/components/profile/pkm-settings-shell";

function LocationMemoryDetail() {
  const searchParams = useSearchParams();
  return <PkmNaturalPanel view="location-detail" locationMemoryId={searchParams.get("memory")} />;
}

export default function LocationMemoryDetailPage() {
  return (
    <div className="contents" data-one-type-scale="16-14-12">
      <PkmSettingsShell title="Location memory detail" titleVisuallyHidden>
        <Suspense fallback={<p role="status" data-one-type-role="caption">Opening Location memory…</p>}>
          <LocationMemoryDetail />
        </Suspense>
      </PkmSettingsShell>
    </div>
  );
}
