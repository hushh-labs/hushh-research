import type { Metadata } from "next";
import { Suspense } from "react";

import { AppPageShell } from "@/components/app-ui/app-page-shell";

import ReferralLandingPageClient from "./page-client";

const title = "You're invited to One";
const description = "One is your private personal agent. You decide what it can see and share.";
const shareImage = { url: "/brand/share-card.png", width: 1200, height: 630, alt: "One" };

// The same card for every invite: a link preview must not reveal who sent it.
export const metadata: Metadata = {
  title,
  description,
  openGraph: { title, description, siteName: "Hussh", type: "website", images: [shareImage] },
  twitter: { card: "summary_large_image", title, description, images: [shareImage] },
};

const nativeStaticExportSlug =
  process.env.ONE_REFERRAL_NATIVE_TEST_SLUG || "native-test-referral";

export async function generateStaticParams(): Promise<Array<{ slug: string }>> {
  if (process.env.CAPACITOR_BUILD !== "true") {
    return [];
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
    <AppPageShell>
      <Suspense fallback={null}>
        <ReferralLandingPageClient slug={slug} />
      </Suspense>
    </AppPageShell>
  );
}
