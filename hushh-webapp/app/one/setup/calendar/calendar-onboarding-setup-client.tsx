"use client";

import { useState } from "react";

import { CalendarAgentPage } from "@/components/calendar/calendar-agent-page";
import calendarType from "@/components/calendar/calendar-presentation.module.css";
import { PausedCapabilityRedirect } from "@/components/onboarding/paused-capability-redirect";
import {
  SetupCapabilityLoading,
  useSetupCapabilityCoordinator,
} from "@/components/onboarding/setup/setup-capability-coordinator";
import { ROUTES } from "@/lib/navigation/routes";
import { isOneCapabilityEnabled } from "@/lib/onboarding/one-capabilities";

/** Calendar setup adapter; the agent workspace owns OAuth and connection state. */
export function CalendarOnboardingSetupClient() {
  if (!isOneCapabilityEnabled("calendar")) {
    return (
      <PausedCapabilityRedirect
        href={ROUTES.ONE_SETUP}
        label="Opening setup…"
      />
    );
  }
  return <EnabledCalendarOnboardingSetup />;
}

function EnabledCalendarOnboardingSetup() {
  const [connected, setConnected] = useState(false);
  const coordinator = useSetupCapabilityCoordinator({
    capabilityId: "calendar",
    isOperationallyReady: connected,
    finishActionId: "setup.finish_calendar",
    skipActionId: "setup.skip_calendar",
    resumeReadinessFromCallback: true,
    terminalControlId: (ready) =>
      ready ? "finish_calendar_setup" : "skip_calendar_setup",
  });

  if (!coordinator.isReady) {
    return <SetupCapabilityLoading label="Preparing Calendar setup…" className={calendarType.routeLoading} />;
  }

  return (
    <CalendarAgentPage
      journeyVariant="onboarding"
      onConnectionStateChange={setConnected}
      onFinishSetup={() => void coordinator.finish()}
      finishingSetup={coordinator.isSettling}
      onSkipSetup={() => void coordinator.skip()}
      skippingSetup={coordinator.isSettling}
    />
  );
}
