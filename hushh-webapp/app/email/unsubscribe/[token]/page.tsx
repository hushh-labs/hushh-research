import { Suspense } from "react";
import type { Metadata } from "next";
import { connection } from "next/server";

import EmailUnsubscribePageClient from "./page-client";

export const metadata: Metadata = {
  title: "Email preferences | Hussh One",
  description: "Manage or pause emails from Hussh One in one click.",
  referrer: "no-referrer",
  robots: {
    index: false,
    follow: false,
    nocache: true,
    googleBot: { index: false, follow: false },
  },
};

export async function generateStaticParams(): Promise<Array<{ token: string }>> {
  return [
    {
      token:
        process.env.CAPACITOR_BUILD === "true"
          ? "native-unsubscribe-token"
          : "email-unsubscribe-probe",
    },
  ];
}

export default async function EmailUnsubscribePage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  if (process.env.CAPACITOR_BUILD !== "true") {
    await connection();
  }
  await params;
  return (
    <Suspense fallback={null}>
      <EmailUnsubscribePageClient />
    </Suspense>
  );
}
