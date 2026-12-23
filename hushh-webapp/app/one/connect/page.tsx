import { Suspense } from "react";

import ConnectPageClient from "@/app/connect/page-client";
import { RouteSuspenseFallback } from "@/components/system/route-suspense-fallback";

export default function ConnectPage() {
  return (
    <Suspense fallback={<RouteSuspenseFallback label="Loading Connect…" />}>
      <ConnectPageClient />
    </Suspense>
  );
}
