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
import { openProfilePane } from "@/lib/navigation/profile-pane";
import { useOneVoiceLiveEnabled, useOneVoiceReadiness, useOneVoiceCommandsEnabled } from "@/lib/one-voice/readiness";

const VOICE_HOSTING_UNAVAILABLE_LABEL = "Live voice unavailable. Type or check Hosting";
const VOICE_AZURE_UNAVAILABLE_LABEL = "Live voice unavailable on Azure hosting";

/**
 * The persistent agent launcher. One stable entry point, two owners: the
 * bounded command bar while Live is off, the One Live Voice control when the
 * server says Live is on. The bottom shell always renders `<AgentBar layout="slot" />`.
 */
export function AgentBar({ layout = "fixed" }: { layout?: "fixed" | "slot" }) {
  const live = useOneVoiceLiveEnabled();
  const readiness = useOneVoiceReadiness();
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

  const azureHosting =
    readiness.deploymentTarget === "user_azure" ||
    readiness.deploymentTarget === "azure";
  const unavailableLabel = commands
    ? undefined
    : readiness.status === "unknown" && readiness.microphoneOwner !== "none"
      ? "Checking voice connection…"
      : azureHosting
        ? VOICE_AZURE_UNAVAILABLE_LABEL
        : VOICE_HOSTING_UNAVAILABLE_LABEL;
  const openHosting =
    unavailableLabel === VOICE_HOSTING_UNAVAILABLE_LABEL ||
    unavailableLabel === VOICE_AZURE_UNAVAILABLE_LABEL
    ? () => {
        if (typeof window === "undefined") return;
        openProfilePane(window.location.pathname, window.location.search, { panel: "hosting", detail: null }, { returnsToOrigin: true });
      }
    : undefined;
  const control = live ? <OneVoiceControl layout={layout} /> : <CommandAgentBar layout={layout} unavailableLabel={unavailableLabel} onOpenHosting={openHosting} />;
  return layout === "slot" && dock ? <RetainedAgentBar>{control}</RetainedAgentBar> : control;
}
