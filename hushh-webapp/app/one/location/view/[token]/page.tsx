import { Suspense } from "react";
import { connection } from "next/server";

import PublicLocationViewPageClient from "./page-client";

const nativeStaticExportToken =
  process.env.ONE_LOCATION_NATIVE_TEST_PUBLIC_TOKEN || "native-test-token";

export async function generateStaticParams(): Promise<
  Array<{ token: string }>
> {
  // Prerender one inert path so the web build executes connection() and
  // classifies this route as dynamic. An empty list skips that proof and
  // creates an SSG fallback that throws on the first real shared link.
  return [
    {
      token:
        process.env.CAPACITOR_BUILD === "true"
          ? nativeStaticExportToken
          : "public-location-render-probe",
    },
  ];
}

function PublicLocationLoadingShell() {
  return (
    <main className="w-full text-foreground">
      <div className="mx-auto flex w-full max-w-[760px] flex-col px-3 pb-5 pt-[max(16px,calc(env(safe-area-inset-top)+12px))] sm:px-6 sm:pt-[max(32px,calc(env(safe-area-inset-top)+20px))]">
        <div className="rounded-[24px] border border-[color:var(--app-separator)] bg-[color:var(--app-card-surface-default-solid)] p-4 shadow-[var(--app-card-shadow-standard)] sm:p-6">
          <div className="space-y-4">
            <div className="space-y-2">
              <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Live location
              </p>
              <div className="h-6 w-48 animate-pulse rounded-md bg-muted/60" />
              <div className="h-4 w-72 max-w-full animate-pulse rounded-md bg-muted/50" />
            </div>
            <div className="h-[clamp(232px,48vw,320px)] w-full animate-pulse rounded-[20px] bg-muted/45" />
          </div>
        </div>
      </div>
    </main>
  );
}

export default async function PublicLocationViewPage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  // Native exports render the fixture statically; hosted links render per request.
  if (process.env.CAPACITOR_BUILD !== "true") {
    await connection();
  }
  await params;
  return (
    <Suspense fallback={<PublicLocationLoadingShell />}>
      <PublicLocationViewPageClient />
    </Suspense>
  );
}
