"use client";

import { useSearchParams } from "next/navigation";

import { RiaClientRequestDetail } from "@/components/ria/ria-client-request-detail";
import { useAddressPart } from "@/lib/desktop/use-address-part";

export default function RiaClientRequestDetailPageClient({
  clientId,
  requestId,
}: {
  clientId: string;
  requestId: string;
}) {
  const searchParams = useSearchParams();
  const forceTestProfile = (searchParams.get("test_profile") || "").trim() === "1";

  return (
    <RiaClientRequestDetail
      clientId={useAddressPart(2, clientId)}
      requestId={useAddressPart(4, requestId)}
      forceTestProfile={forceTestProfile}
    />
  );
}
