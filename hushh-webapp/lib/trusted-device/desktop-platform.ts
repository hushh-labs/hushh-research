export type DesktopDevicePlatform = "macos" | "windows" | "linux";

const DESKTOP_PLATFORM_LABELS: Record<DesktopDevicePlatform, string> = {
  macos: "Mac",
  windows: "Windows",
  linux: "Linux",
};

const DEFAULT_DESKTOP_DEVICE_NAMES: Record<DesktopDevicePlatform, string> = {
  macos: "your Mac",
  windows: "your Windows computer",
  linux: "your Linux computer",
};

export function isDesktopDevicePlatform(
  platform: string | null | undefined,
): platform is DesktopDevicePlatform {
  return platform === "macos" || platform === "windows" || platform === "linux";
}

export function desktopPlatformLabel(platform: string | null | undefined): string {
  return isDesktopDevicePlatform(platform)
    ? DESKTOP_PLATFORM_LABELS[platform]
    : "computer";
}

export function defaultDesktopDeviceName(platform: string | null | undefined): string {
  return isDesktopDevicePlatform(platform)
    ? DEFAULT_DESKTOP_DEVICE_NAMES[platform]
    : "your computer";
}
