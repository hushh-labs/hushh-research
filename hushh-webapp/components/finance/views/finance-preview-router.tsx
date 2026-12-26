"use client";

import { NativeFinanceLayer } from "@/components/finance/native-finance-workspace";
import { useSearchParams } from "next/navigation";

import { KaiAnalysisPreviewView } from "@/components/finance/views/finance-analysis-preview-view";
import { KaiConnectPreviewView } from "@/components/finance/views/finance-connect-preview-view";
import { KaiMarketPreviewView } from "@/components/finance/views/finance-market-preview-view";

export function KaiPreviewRouter() {
  const searchParams = useSearchParams();
  const preview = searchParams.get("preview");

  if (preview === "analysis") {
    return <NativeFinanceLayer pane="market" active title="Analysis preview" contentPresentation="rich" sections={[]} fallback={<KaiAnalysisPreviewView />} />;
  }

  if (preview === "connect") {
    return <NativeFinanceLayer pane="market" active title="Portfolio setup" contentPresentation="rich" sections={[]} fallback={<KaiConnectPreviewView />} />;
  }

  return <KaiMarketPreviewView />;
}
