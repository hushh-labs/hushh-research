"use client";

import { usePathname } from "next/navigation";
import {
  isPublicEditorialOrLegalRoute,
  normalizeStaticExportPathname,
  resolvePersonRefFromProfilePathname,
  ROUTES,
} from "@/lib/navigation/routes";
import { useOptionalLocationCommand } from "./location-command-provider";
import { RetainedAgentBar } from "./agent-bar-surface";
import { useAgentDockSurface } from "./agent-dock";
import { CommandAgentBar } from "@/components/agent/command-agent-bar";
import { OneVoiceControl } from "@/components/one-voice/one-voice-control";
import { useOneVoiceLiveEnabled, useOneVoiceCommandsEnabled } from "@/lib/one-voice/readiness";

/**
 * The persistent agent launcher. One stable entry point, two owners: the
 * bounded command bar while Live is off, the One Live Voice control when the
 * server says Live is on. The bottom shell always renders `<AgentBar layout="slot" />`.
 */
export function AgentBar({ layout = "fixed" }: { layout?: "fixed" | "slot" }) {
  const live = useOneVoiceLiveEnabled();
  const commands = useOneVoiceCommandsEnabled();
  const dock = useAgentDockSurface();
  const command = useOptionalLocationCommand();
  const pathname = normalizeStaticExportPathname(usePathname());
  if (
    isPublicEditorialOrLegalRoute(pathname) ||
    pathname === ROUTES.LOGIN ||
    pathname === ROUTES.GETTING_STARTED ||
    pathname === ROUTES.DELETE_ACCOUNT ||
    pathname === ROUTES.PHONE_MANDATE ||
    pathname === ROUTES.LOGOUT
  ) {
    return null;
  }
  const sharing = pathname === ROUTES.CONSENTS || pathname === ROUTES.LEGACY_CONSENTS || Boolean(resolvePersonRefFromProfilePathname(pathname));
  if (sharing && !live && !commands && !dock?.composerVisible &&
      !command?.active && !command?.recording && (command?.view.phase ?? "idle") === "idle") return null;

  // Keep the command bar quiet by default when Live voice is off instead of
  // rendering an unprompted unavailable banner or stray Hosting button.
  // Tapping the mic while commands are disabled still surfaces a brief
  // plain-English notice through the command controller.
  const control = live ? <OneVoiceControl layout={layout} /> : <CommandAgentBar layout={layout} />;
  return layout === "slot" && dock ? <RetainedAgentBar>{control}</RetainedAgentBar> : control;
}
