import { createRoot } from "react-dom/client";
import { KaiMarketNewsPage } from "../../components/finance/finance-market-news-page";
import { AppPageShell, AppPageHeaderRegion } from "../../components/app-ui/app-page-shell";
import { PageHeader } from "../../components/app-ui/page-sections";
import { KaiMarketPreviewView } from "../../components/finance/views/finance-market-preview-view";
import { KaiMarketHomeProvider } from "../../components/finance/shared/finance-market-home-context";
import marketStyles from "../../components/finance/shared/market-briefing.module.css";

createRoot(document.getElementById("root")!).render(
  <>
    {window.location.pathname === "/finance-market-news-fixture" ? <KaiMarketNewsPage /> : <AppPageShell width="agent" fitContent className={marketStyles.typography}>
      <AppPageHeaderRegion><PageHeader title="Finance" titleRole="agent" /></AppPageHeaderRegion>
      <KaiMarketHomeProvider><KaiMarketPreviewView /></KaiMarketHomeProvider>
    </AppPageShell>}
  </>,
);
