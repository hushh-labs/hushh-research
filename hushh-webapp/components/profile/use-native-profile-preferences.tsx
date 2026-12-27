"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { useStableThemeSelection } from "@/components/theme-toggle";
import { readAccentPalette } from "@/components/app-ui/native-accent-choice";
import { useAccent, writeAccent } from "@/lib/theme/accent";
import { useConsentNotificationState } from "@/components/consent/notification-provider";
import { NotificationSettingsService } from "@/lib/services/notification-settings-service";
import { useSettings } from "@/lib/services/settings-service";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { nativeDrawers, type NativeProfilePage } from "@/lib/capacitor/native-drawers";
import type { NativeProfileStyleScenePort } from "@/lib/capacitor/native-profile-style-scene";
import type { NativeDrawerActions } from "@/lib/capacitor/native-drawer-presentation";
import { useCommunicationPreferencesEditor, type CommunicationPreferencesProps } from "./communication-preferences-section";
import { NativeStyleSheet } from "./native-writing-style-editor";
import { useExperimentalNativeInterface } from "./experimental-native-interface";

/** A complete settings page projection. Existing theme, Settings and encrypted
 * writing-style writers remain the only operation owners. No native persistence. */
export function useNativeProfilePreferences({ enabled, retainDraft, onFinance, onGemini, onVoice, onCoreFiles, ...credentials }: {
  enabled: boolean; retainDraft: boolean; onFinance?: () => void; onGemini: () => void; onVoice: () => void; onCoreFiles: () => void;
} & Omit<CommunicationPreferencesProps, "onRequestUnlock" | "nativeScene">) {
  const { activeTheme, selectTheme } = useStableThemeSelection();
  const accent = useAccent();
  const [palette, setPalette] = useState(readAccentPalette);
  useLayoutEffect(() => { setPalette(current => current ?? readAccentPalette()); }, []);
  const [settings, updateSettings] = useSettings();
  const nativeInterface = useExperimentalNativeInterface();
  const { deliveryMode, deliveryDetail, retryPushRegistration, isRetryingPushRegistration } =
    useConsentNotificationState();
  const openDeviceSettings = deliveryMode === "push_active" || deliveryMode === "push_blocked" ||
    ["native_alerts_disabled", "native_sound_disabled", "native_emergency_sound_disabled"].includes(deliveryDetail ?? "");
  const hapticsRevision = useRef(0);
  const mounted = useRef(true);
  const [styleOpen, setStyleOpen] = useState(false);
  const style = useCommunicationPreferencesEditor(retainDraft ? credentials : { userId: null, vaultKey: null, vaultOwnerToken: null });
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { if (!enabled) setStyleOpen(false); }, [enabled]);
  useEffect(() => { if (enabled && style.ready && style.suggested) setStyleOpen(true); }, [enabled, style.ready, style.suggested]);
  const changeHaptics = async (value: boolean) => {
    if (!enabled || !settings) return;
    const revision = ++hapticsRevision.current;
    try {
      await updateSettings({ hapticFeedback: value });
    } catch {
      if (mounted.current && revision === hapticsRevision.current) {
        morphyToast.error("Couldn’t save app haptics.");
      }
    }
  };
  const openNotificationSettings = async () => {
    try {
      if ((await NotificationSettingsService.open())?.opened) return;
    } catch {
      // Both refused and failed opens leave the user on Preferences.
    }
    if (mounted.current) morphyToast.error("Couldn’t open notification settings.");
  };
  const page: NativeProfilePage = { id: "preferences", title: "Preferences", sections: [
    { id: "preferences-appearance", rows: [
      { id: "preferences-theme", label: "Appearance", enabled: activeTheme !== null, artworkId: "appearance", options: [
        { id: "theme-light", label: "Light", symbol: "sun.max", selected: activeTheme === "light" },
        { id: "theme-system", label: "System", symbol: "desktopcomputer", selected: activeTheme === "system" || activeTheme === null },
        { id: "theme-dark", label: "Dark", symbol: "moon", selected: activeTheme === "dark" },
      ] },
      { id: "preferences-accent", label: "Accent", enabled: !!palette, artworkId: "accent", options: [
        { id: "accent-blue", label: "Blue", ...(palette ? { colorHex: palette.blue } : {}), selected: accent === "blue" },
        { id: "accent-gold", label: "Molten Gold", ...(palette ? { colorHex: palette.gold } : {}), selected: accent === "gold" },
      ] },
      { id: "preferences-haptics", label: "App haptics", enabled: !!settings, toggle: true,
        artworkId: "devices", options: [
          { id: "haptics-on", label: "On", selected: settings?.hapticFeedback === true },
          { id: "haptics-off", label: "Off", selected: settings?.hapticFeedback !== true },
        ] },
      ...(nativeInterface.available ? [{ id: "preferences-native-interface", label: "Native interface", detail: nativeInterface.description,
        enabled: nativeInterface.ready && !nativeInterface.saving, pending: nativeInterface.saving, toggle: true, artworkId: "appearance",
        options: [
          { id: "native-interface-on", label: "On", selected: nativeInterface.selected },
          { id: "native-interface-off", label: "Off", selected: !nativeInterface.selected },
        ] }, ...(nativeInterface.pendingChange ? [{ id: "preferences-native-interface-undo", label: "Keep current interface", detail: "Cancel the pending change.", enabled: !nativeInterface.saving, artworkId: "appearance", chevron: true }] : [])] : []),
    ] },
    { id: "preferences-notifications-section", title: "Notifications", rows: [
      { id: "preferences-notifications", label: openDeviceSettings ? "Notification settings" : "Turn on notifications",
        enabled: !isRetryingPushRegistration, pending: isRetryingPushRegistration, symbol: "bell",
        chevron: openDeviceSettings },
    ] },
    { id: "preferences-agent", rows: [
      ...(onFinance ? [{ id: "preferences-finance", label: "Finance & Investing", detail: "Risk comfort, time horizon, and advisor preferences.", enabled: true, symbol: "chart.pie", chevron: true }] : []),
      { id: "preferences-gemini", label: "AI connection", detail: "Cloud connection or your own key.", enabled: true, artworkId: "ai-connection", chevron: true },
      { id: "preferences-voice", label: "Voice", detail: "Voice and safety controls.", enabled: true, artworkId: "voice", chevron: true },
      { id: "preferences-core-files", label: "Style and core files", detail: "Purpose, writing and memory.", enabled: true, artworkId: "style-tone", chevron: true },
      // The writing form opens only to review a change One suggested in chat.
      ...(style.suggested || style.dirty ? [{ id: "preferences-style", label: "Suggested writing style", enabled: style.ready && !style.unavailable,
        artworkId: "style-tone", chevron: true, trailing: style.suggested ? "Suggested in Chat" : "Unsaved" }] : []),
    ] },
  ] };
  const rows: NativeDrawerActions["rows"] = new Map<string, () => void | Promise<void>>([
    ["theme-light", () => selectTheme("light")], ["theme-dark", () => selectTheme("dark")], ["theme-system", () => selectTheme("system")],
    ["accent-blue", () => { writeAccent("blue"); }], ["accent-gold", () => { writeAccent("gold"); }],
    // Native holds the entire drawer until the handler returns. The settings
    // service publishes the tap immediately and rolls back failed persistence.
    ["haptics-on", () => { void changeHaptics(true); }],
    ["haptics-off", () => { void changeHaptics(false); }],
    ["native-interface-on", () => nativeInterface.change(true)], ["native-interface-off", () => nativeInterface.change(false)],
    ["preferences-native-interface-undo", () => nativeInterface.change(nativeInterface.active)],
    ["preferences-notifications", async () => {
      if (!enabled || isRetryingPushRegistration) return;
      if (!openDeviceSettings) {
        try {
          const { FirebaseMessaging } = await import("@capacitor-firebase/messaging");
          const current = await FirebaseMessaging.checkPermissions();
          if (current.receive === "denied") {
            return openNotificationSettings();
          }
          if (current.receive !== "granted") {
            const requested = await FirebaseMessaging.requestPermissions();
            if (requested.receive !== "granted") return;
          }
        } catch {
          /* Fall through to provider registration if direct bridge is unavailable. */
        }
        retryPushRegistration();
        return;
      }
      return openNotificationSettings();
    }],
    ...(onFinance ? [["preferences-finance", onFinance] as const] : []),
    ["preferences-gemini", onGemini], ["preferences-voice", onVoice], ["preferences-core-files", onCoreFiles], ["preferences-style", () => setStyleOpen(true)],
  ]);
  return { page, rows, formScene: enabled && styleOpen ? "writing-style" as const : null,
    editor: (destinationId?: string) => enabled && styleOpen && destinationId ?
    <NativeStyleSheet model={style} plugin={nativeDrawers() as ReturnType<typeof nativeDrawers> & NativeProfileStyleScenePort}
      destinationId={destinationId} onClose={() => setStyleOpen(false)} onFallback={() => {
        setStyleOpen(false); morphyToast.error("Writing style couldn’t open. Please try again.");
      }} /> : null };
}
