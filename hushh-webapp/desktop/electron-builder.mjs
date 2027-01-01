// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { assertProductionElectronFuses } from "./src/main/security-policy.mjs";

const electronFuses = {
  runAsNode: false,
  enableNodeOptionsEnvironmentVariable: false,
  enableNodeCliInspectArguments: false,
  onlyLoadAppFromAsar: true,
  enableEmbeddedAsarIntegrityValidation: true,
  enableCookieEncryption: true,
  grantFileProtocolExtraPrivileges: false,
};
assertProductionElectronFuses(electronFuses);

/** Unsigned builds for the team. Signing and updates come in Phase 4. */
const config = {
  appId: "ai.hussh.one.desktop.dev",
  productName: "One Dev",
  artifactName: "one-dev-${version}-${os}-${arch}.${ext}",
  directories: { output: "dist" },
  files: [
    "out/**",
    "package.json",
    { from: "../out", to: "pages" },
    { from: "../assets/android", to: ".", filter: ["play-store-icon-512.png"] },
  ],
  extraResources: [
    { from: "engine/${os}-${arch}", to: "engine" },
    { from: "models/llama.cpp-LICENSE.txt", to: "engine/LICENSE" },
  ],
  extraMetadata: { desktopName: "one-dev.desktop", productName: "One Dev" },
  electronLanguages: ["en", "en-US"],
  publish: null,
  electronFuses,
  icon: "../ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png",
  mac: {
    target: ["dmg"],
    identity: "-",
    category: "public.app-category.productivity",
    entitlements: "mac-entitlements.plist",
    entitlementsInherit: "mac-entitlements.plist",
    extendInfo: {
      NSMicrophoneUsageDescription: "One uses the microphone when you talk with it or make a call.",
      NSCameraUsageDescription: "One uses the camera for video calls and to scan cards.",
      NSLocationWhenInUseUsageDescription:
        "One uses where you are to show your map and to share it with people you choose.",
    },
  },
  win: { target: ["nsis"] },
  linux: {
    target: ["AppImage", "deb"],
    category: "Network",
    executableName: "one-dev",
    syncDesktopName: true,
  },
  deb: {
    // electron-builder's own list, and the last two for the model engine.
    depends: [
      "libgtk-3-0",
      "libnotify4",
      "libnss3",
      "libxss1",
      "libxtst6",
      "xdg-utils",
      "libatspi2.0-0",
      "libuuid1",
      "libsecret-1-0",
      "libgomp1",
      "libvulkan1",
    ],
  },
};

export default config;
