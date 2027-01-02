import { Suspense } from "react";

import RiaClientAccountDetailPageClient from "./page-client";

const nativeStaticExportUserId =
  process.env.REVIEWER_UID ||
  process.env.UAT_SMOKE_USER_ID ||
  process.env.KAI_TEST_USER_ID ||
  "UWHGeUyfUAbmEl5xwIPoWJ7Cyft2";

export async function generateStaticParams(): Promise<Array<{ userId: string; accountId: string }>> {
  // The root layout reads the request nonce. An empty list makes the web build
  // treat this route as static, so every real link would fail with a 500.
  if (process.env.CAPACITOR_BUILD !== "true") {
    return [{ userId: "client-render-probe", accountId: "account-render-probe" }];
  }
  return [...new Set([nativeStaticExportUserId, "native-audit-fixture"])].map(userId => ({
    userId,
    accountId: "acct_demo_taxable_main",
  }));
}

export default async function RiaClientAccountDetailPage({
  params,
}: {
  params: Promise<{ userId: string; accountId: string }>;
}) {
  const resolvedParams = await params;

  return (
    <Suspense fallback={null}>
      <RiaClientAccountDetailPageClient
        clientId={decodeURIComponent(resolvedParams.userId)}
        accountId={decodeURIComponent(resolvedParams.accountId)}
      />
    </Suspense>
  );
}
