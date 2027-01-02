import type { NextConfig } from "next";
import path from "path";

import packageJson from "./package.json";
import { execFileSync } from "node:child_process";
import { HUSHH_MARK_PATH } from "./lib/brand/hushh-mark";

// Covers direct Next builds, including native exports that skip npm hooks.
execFileSync(process.execPath, [path.resolve("scripts/prepare-wallet-ocr.mjs")], { stdio: "pipe" });

/**
 * Next.js Configuration
 *
 * Supports three modes:
 * 1. Web/Cloud Run (Default): Standard server-side build, API routes enabled.
 * 2. Capacitor (Mobile): Static export, API routes disabled (ignored).
 * 3. Desktop (Electron): Static export, API routes disabled, local-first runtime enabled.
 *
 * Usage:
 * - Web: npm run build
 * - Mobile: npm run cap:build (sets CAPACITOR_BUILD=true)
 * - Desktop: npm run desktop:build (sets DESKTOP_BUILD=true)
 */

const isCapacitorBuild = process.env.CAPACITOR_BUILD === "true";
const isDesktopBuild = process.env.DESKTOP_BUILD === "true";
const isStaticClientBuild = isCapacitorBuild || isDesktopBuild;
const brandMarkUrl = new URL(HUSHH_MARK_PATH, "https://one.hushh.ai");

/**
 * Stamp a real app version into the client bundle.
 *
 * `NEXT_PUBLIC_*` is inlined at build time, and nothing was supplying
 * `NEXT_PUBLIC_CLIENT_VERSION`, so every observability event on every platform
 * reported `app_version: "unknown"`. That makes it impossible to tell whether
 * a release moved a metric, whether an old build is still in the wild, or
 * whether new instrumentation actually shipped.
 *
 * An explicitly supplied value still wins. The package version is the floor,
 * so the worst case is a real version instead of "unknown".
 */
const clientVersion =
  String(process.env.NEXT_PUBLIC_CLIENT_VERSION || "").trim() ||
  String(packageJson.version || "").trim() ||
  "unknown";
const vaultWriteProtocolVersion =
  String(process.env.NEXT_PUBLIC_VAULT_WRITE_PROTOCOL_VERSION || "").trim() ||
  "2.0.0";

const config: NextConfig = {
  env: {
    NEXT_PUBLIC_CLIENT_VERSION: clientVersion,
    NEXT_PUBLIC_VAULT_WRITE_PROTOCOL_VERSION: vaultWriteProtocolVersion,
    NEXT_PUBLIC_DESKTOP_BUILD: isDesktopBuild ? "true" : "false",
  },

  // This selects the native export destination, not an isolated compiler cache:
  // Next's static-export build still uses `.next` internally. Serialize native
  // exports with same-worktree dev/CI compilation and verify fresh native CSS.
  distDir: process.env.NEXT_DIST_DIR || ".next",

  // Keep file tracing and workspace discovery scoped to this monorepo.
  outputFileTracingRoot: path.join(process.cwd(), ".."),

  // Local QA uses 127.0.0.1 so browser checks and user-opened localhost URLs
  // can receive Next.js dev resources such as the HMR websocket.
  allowedDevOrigins: ["127.0.0.1"],

  // Dynamic output mode
  // 'standalone' is REQUIRED for Docker/Cloud Run builds to reduce image size
  output: isStaticClientBuild ? "export" : "standalone",

  // Trailing slash is important for static export routing
  trailingSlash: isStaticClientBuild,

  // Page Extensions Strategy for Static Client Builds (Capacitor / Desktop)
  // Packaged apps leave out the web-only app/api route handlers, which are .ts.
  // `cap:build` does that with --debug-build-paths. Desktop also builds on
  // Windows, where that filter matches no page, so it leaves .ts out here.
  // Next's app loader fails with fewer than two extensions.
  pageExtensions: isDesktopBuild
    ? ["tsx", "jsx"]
    : isCapacitorBuild
      ? ["tsx", "ts"]
      : ["tsx", "ts", "jsx", "js"], // Web: Include everything

  images: {
    // Unoptimized for static export (Mobile / Desktop)
    // Optimized for cloud (Web)
    unoptimized: isStaticClientBuild,
    formats: ["image/webp", "image/avif"],
    // Keep Next's query-free local image policy, with one exact brand cache revision.
    localPatterns: [
      { pathname: "**", search: "" },
      { pathname: brandMarkUrl.pathname, search: brandMarkUrl.search },
    ],
    // Standard device sizes
    deviceSizes: [640, 750, 828, 1080, 1200, 1920, 2048, 3840],
    imageSizes: [16, 32, 48, 64, 96, 128, 256, 384],
    minimumCacheTTL: 60,
    dangerouslyAllowSVG: true,
    contentDispositionType: "inline",
    contentSecurityPolicy: "default-src 'self'; script-src 'none'; sandbox;",
  },

  // Short first-party booking links: /b/<code> opens the guest page for that code. The code moves into the
  // URL fragment, which the page reads once and removes, exactly as for a full /calendar/book#<capability>
  // link. The static native export has no server to redirect, and guests never open it there.
  ...(isStaticClientBuild
    ? {}
    : {
        async redirects() {
          return [
            {
              source: "/b/:code([A-Za-z0-9_-]{10})",
              destination: "/calendar/book#:code",
              permanent: false,
            },
            // A guest's private booking receipt: /b/r/<link code>.<booking code>. The code opens the same page
            // as the long receipt link, which keeps working.
            {
              source: "/b/r/:code([A-Za-z0-9_-]{10}\\.[A-Za-z0-9_-]{10})",
              destination: "/calendar/book#:code",
              permanent: false,
            },
          ];
        },
      }),

  // Performance optimizations
  compress: true,
  poweredByHeader: false,
  reactStrictMode: false,
  productionBrowserSourceMaps: false,
  onDemandEntries: {
    maxInactiveAge: 15 * 60 * 1000,
    pagesBufferLength: 12,
  },
  // Source maps are already disabled for production browser bundles. Keep the
  // prerender phase bounded too; Next enables these by default and they add no
  // value to the separately typechecked/linted release lane.
  enablePrerenderSourceMaps: false,
  // Strip console.* from production client bundles (keep error/warn for triage).
  // No effect on dev or on the server runtime.
  compiler: {
    removeConsole: isStaticClientBuild ? false : { exclude: ["error", "warn"] },
  },
  experimental: {
    // Bound page collection and the explicit webpack fallback. The default
    // Next 16 Turbopack build avoids the webpack server compiler that exceeded
    // 25 GB RSS on this app; two workers preserve useful post-compile parallelism.
    cpus: 2,
    memoryBasedWorkersCount: false,
    workerThreads: false,
    webpackBuildWorker: true,
    parallelServerCompiles: false,
    parallelServerBuildTraces: false,
    optimizePackageImports: ["@phosphor-icons/react", "lucide-react"],
    // Retain prefetched and visited App Router client segments in memory within
    // the active browser tab so /one/* agent drill-ins and back-returns resolve
    // instantaneously without redundant ?_rsc= server round-trips. Server HTTP
    // responses remain uncached (`await connection()` -> Cache-Control: no-store).
    staleTimes: {
      dynamic: 180,
      static: 300,
    },
    // UAT serves from an immutable Cloud Run image. Preload server entries so
    // unreadable image-layer chunks fail during startup instead of on a user's
    // first request, and keep cold-route latency out of the request path.
    preloadEntriesOnStart: true,
    serverSourceMaps: false,
    serverComponentsHmrCache: true,
    webpackMemoryOptimizations: true,
  },
};

export default config;
