import { EnvironmentBanner } from "@/components/system/environment-banner";
import { NetworkStatusBanner } from "@/components/system/network-status-banner";
import { BootSurface } from "@/components/app-ui/boot-surface";
import { JsonLd } from "@/components/seo/json-ld";
import { ThemeProvider } from "@/components/theme-provider";
import { resolveEnvironmentNotice } from "@/lib/app-env";
import { SITE_URL } from "@/lib/seo/site";
import { buildOrganizationGraph } from "@/lib/seo/structured-data";
import type { Metadata, Viewport } from "next";
import Script from "next/script";
import "./globals.css";
import { RootLayoutClient } from "./layout-client";
import {
  resolveAnalyticsMeasurementId,
  resolveGtmContainerId,
  shouldLoadWebAnalyticsScripts,
} from "@/lib/observability/env";
import { buildWebAnalyticsBootstrap } from "@/lib/observability/page-context";

const gtmContainerId = resolveGtmContainerId();
const analyticsMeasurementId = resolveAnalyticsMeasurementId();
const loadWebAnalyticsScripts = shouldLoadWebAnalyticsScripts();
const nativeRuntimeAttestation = (() => {
  const value = String(process.env.NEXT_PUBLIC_HUSHH_NATIVE_RUNTIME_ATTESTATION || "").trim();
  return /^[a-f0-9]{64}$/.test(value) ? value : "";
})();
const webReleaseSha = (() => {
  const value = String(process.env.HUSHH_DEPLOY_SHA || "").trim();
  return /^[a-f0-9]{40}$/.test(value) ? value : "";
})();
// Only an explicit production build looks like production: every other build
// is labelled in the page, in the title, and to crawlers.
const environmentNotice = resolveEnvironmentNotice();
const ROOT_TITLE = "Hussh One | Agent One";

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: environmentNotice
    ? { default: `${environmentNotice.titlePrefix} ${ROOT_TITLE}`, template: `${environmentNotice.titlePrefix} %s` }
    : ROOT_TITLE,
  ...(environmentNotice ? { robots: { index: false, follow: false } } : {}),
  description:
    "Private AI agents with consent at the core. Your information, your control.",
  keywords: [
    "AI agents",
    "private AI",
    "Hussh One",
    "consent-first",
    "privacy",
  ],
  authors: [{ name: "Hussh Labs" }],
  icons: {
    icon: [
      { url: "/quiet-emoji-icon.svg", type: "image/svg+xml" },
      { url: "/quiet-emoji-icon.png", type: "image/png", sizes: "512x512" },
      { url: "/favicon.ico", sizes: "any" },
    ],
    shortcut: "/quiet-emoji-icon.svg",
    apple: "/quiet-emoji-icon.png",
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: "black-translucent",
    title: "Hussh One",
  },
  manifest: "/manifest.webmanifest",
  openGraph: {
    title: "Hussh One | Agent One",
    description: "Private AI agents with consent at the core.",
    siteName: "Hussh",
    url: SITE_URL,
    type: "website",
    images: [
      {
        url: "/quiet-emoji-icon.png",
        width: 512,
        height: 512,
        alt: "Hussh One",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: "Hussh One | Agent One",
    description: "Private AI agents with consent at the core.",
    images: ["/quiet-emoji-icon.png"],
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 5,
  userScalable: true,
  viewportFit: "cover",
  // Mobile web keeps its layout viewport stable while the on-screen keyboard
  // resizes the visual viewport. KeyboardInsetManager owns that overlap and
  // publishes it once as --kb-height; resizes-content would double-reserve
  // space in chat and the command palette.
  interactiveWidget: "resizes-visual",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    { media: "(prefers-color-scheme: dark)", color: "#0e0e10" },
  ],
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html
      lang="en"
      suppressHydrationWarning
      className="h-full"
      data-app-environment={environmentNotice?.environment}
    >
      <head>
        {webReleaseSha ? (
          <meta name="x-hushh-web-release" content={webReleaseSha} />
        ) : null}
        <link
          rel="preload"
          href="/fonts/GoogleSansFlex/google-sans-flex-latin-variable.woff2"
          as="font"
          type="font/woff2"
          crossOrigin="anonymous"
        />
        <JsonLd data={buildOrganizationGraph()} />
        {/* Accent no-FOUC: apply the persisted accent preference before first
            paint (default iOS Blue needs no attribute; gold sets data-accent).
            Body mirrors ACCENT_NO_FOUC_SCRIPT in lib/theme/accent.ts. */}
        <Script
          id="accent-no-fouc"
          strategy="beforeInteractive"
          dangerouslySetInnerHTML={{
            __html: `try{var a=localStorage.getItem("hushh.app.accent.v1");if(a==="gold"){document.documentElement.setAttribute("data-accent","gold");}}catch(e){}`,
          }}
        />
        <Script
          id="native-ios-class"
          strategy="beforeInteractive"
          dangerouslySetInnerHTML={{
            __html: `try{var c=window.Capacitor;if(c&&typeof c.getPlatform==="function"&&c.getPlatform()==="ios"){document.documentElement.classList.add("native-ios");}else if(c&&typeof c.getPlatform==="function"&&c.getPlatform()==="android"){document.documentElement.classList.add("native-android");}}catch(e){}`,
          }}
        />
        {/* Fresh web visitor boot bypass: avoid showing an agent wake splash
            to first-time signed-out visitors on `/` or `/login`, while keeping
            returning signed-in visitors protected from a pre-hydration guest flash. */}
        <Script
          id="guest-boot-bypass"
          strategy="beforeInteractive"
          dangerouslySetInnerHTML={{
            __html: `try{var r=document.documentElement;if(!r.classList.contains("native-ios")&&!r.classList.contains("native-android")){var p=window.location.pathname.replace(/\\/+$/,"")||"/";var s=window.location.search||"";if((p==="/"||p==="/login")&&!s){var h=localStorage.getItem("hushh.auth.session_hint.v1")==="1";if(!h){for(var i=0;i<localStorage.length;i++){var k=localStorage.key(i);if(k&&k.indexOf("firebase:authUser:")===0){h=true;break;}}}r.setAttribute(h?"data-boot-returning-entry":"data-boot-guest-entry","1");}}}catch(e){}`,
          }}
        />
        {nativeRuntimeAttestation ? (
          <Script
            id="hushh-native-runtime-attestation"
            strategy="beforeInteractive"
            dangerouslySetInnerHTML={{
              // This is a non-secret build fingerprint. The local Plaid proof
              // verifies the copied WebView output contains the fingerprint
              // derived from its exact backend/environment configuration.
              __html: `window.__HUSHH_NATIVE_RUNTIME_ATTESTATION__=${JSON.stringify(nativeRuntimeAttestation)};`,
            }}
          />
        ) : null}
        <Script id="calendar-book-consume" strategy="beforeInteractive" dangerouslySetInnerHTML={{ __html: "if(window.location.pathname.replace(/\\/$/,'')==='/calendar/book'&&window.location.hash){window.__oneCalendarBookCapability=window.location.hash.slice(1);window.history.replaceState(window.history.state,'',window.location.pathname);}" }} />
        <Script id="calendar-capability-consume" strategy="beforeInteractive" dangerouslySetInnerHTML={{ __html: "if(window.location.pathname.replace(/\\/$/,'')==='/calendar/reschedule'&&window.location.hash){window.__oneCalendarReschedulingCapability=window.location.hash.slice(1);window.history.replaceState(window.history.state,'',window.location.pathname);}" }} />
        {loadWebAnalyticsScripts && (analyticsMeasurementId || gtmContainerId) ? (
          <>
            <Script
              id="ga-base"
              strategy="beforeInteractive"
              dangerouslySetInnerHTML={{
                __html: buildWebAnalyticsBootstrap(analyticsMeasurementId),
              }}
            />
            {analyticsMeasurementId ? <Script
              id="ga-loader"
              strategy="afterInteractive"
              src={`https://www.googletagmanager.com/gtag/js?id=${analyticsMeasurementId}`}
            /> : null}
          </>
        ) : null}
        {loadWebAnalyticsScripts && gtmContainerId ? (
          <Script
            id="gtm-base"
            strategy="afterInteractive"
            dangerouslySetInnerHTML={{
              __html: `(function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':Date.now(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src='https://www.googletagmanager.com/gtm.js?id='+i+dl;f.parentNode&&f.parentNode.insertBefore(j,f);})(window,document,'script','dataLayer','${gtmContainerId}');`,
            }}
          />
        ) : null}
      </head>
      <body
        suppressHydrationWarning
        className="font-sans antialiased min-h-[100dvh] flex flex-col overflow-x-hidden"
      >
        <ThemeProvider attribute="class" defaultTheme="system" enableSystem>
          {/* One boot surface for the whole cold-start sequence. Outside
              every Suspense boundary, so it is in each route's static HTML
              and continues the native splash from the first frame. */}
          <BootSurface />
          <EnvironmentBanner notice={environmentNotice} />
          <NetworkStatusBanner />
          <RootLayoutClient fontClasses="">
            {children}
          </RootLayoutClient>
        </ThemeProvider>
      </body>
    </html>
  );
}
