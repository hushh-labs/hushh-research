"use client";

import { useSearchParams } from "next/navigation";

import { RiaClientAccountDetail } from "@/components/ria/ria-client-account-detail";
import { useAddressPart } from "@/lib/desktop/use-address-part";

export default function RiaClientAccountDetailPageClient({
  clientId,
  accountId,
}: {
  clientId: string;
  accountId: string;
}) {
  const searchParams = useSearchParams();
  const forceTestProfile = (searchParams.get("test_profile") || "").trim() === "1";

  return (
    <RiaClientAccountDetail
      clientId={useAddressPart(2, clientId)}
      accountId={useAddressPart(4, accountId)}
      forceTestProfile={forceTestProfile}
    />
  );
}
