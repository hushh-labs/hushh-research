import type { Metadata } from "next";
import { Suspense } from "react";

import { oneShareMetadata } from "@/lib/seo/one-share";

import ReferralLandingPageClient from "./page-client";

export const metadata: Metadata = oneShareMetadata("invite");

const nativeStaticExportSlug =
  process.env.ONE_REFERRAL_NATIVE_TEST_SLUG || "native-test-referral";

export async function generateStaticParams(): Promise<Array<{ slug: string }>> {
  // The root layout reads the request nonce. An empty list makes the web build
  // treat this route as static, so every real link would fail with a 500.
  if (process.env.CAPACITOR_BUILD !== "true") {
    return [{ slug: "referral-render-probe" }];
  }
  return [{ slug: nativeStaticExportSlug }];
}

export default async function ReferralLandingPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  return (
    <Suspense fallback={null}>
      <ReferralLandingPageClient key={slug} slug={slug} />
    </Suspense>
  );
}
