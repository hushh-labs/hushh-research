import { Suspense } from "react";

import RiaClientRequestDetailPageClient from "./page-client";

const nativeStaticExportUserId =
  process.env.REVIEWER_UID ||
  process.env.UAT_SMOKE_USER_ID ||
  process.env.KAI_TEST_USER_ID ||
  "UWHGeUyfUAbmEl5xwIPoWJ7Cyft2";

export async function generateStaticParams(): Promise<Array<{ userId: string; requestId: string }>> {
  // The root layout reads the request nonce. An empty list makes the web build
  // treat this route as static, so every real link would fail with a 500.
  if (process.env.CAPACITOR_BUILD !== "true") {
    return [{ userId: "client-render-probe", requestId: "request-render-probe" }];
  }
  return [...new Set([nativeStaticExportUserId, "native-audit-fixture"])].map(userId => ({
    userId,
    requestId: "request_demo_kai_specialized_bundle",
  }));
}

export default async function RiaClientRequestDetailPage({
  params,
}: {
  params: Promise<{ userId: string; requestId: string }>;
}) {
  const resolvedParams = await params;

  return (
    <Suspense fallback={null}>
      <RiaClientRequestDetailPageClient
        clientId={decodeURIComponent(resolvedParams.userId)}
        requestId={decodeURIComponent(resolvedParams.requestId)}
      />
    </Suspense>
  );
}
