import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockTrackOneLocationJourneyAction } = vi.hoisted(() => ({
  mockTrackOneLocationJourneyAction: vi.fn(),
}));

vi.mock("@/lib/observability/location-events", () => ({
  trackOneLocationJourneyAction: mockTrackOneLocationJourneyAction,
}));

import {
  clearLocationPerformanceEvidence,
  logLocationRuntimeTelemetry,
  markLocationPermissionResultObserved,
} from "@/lib/one-location/one-location-runtime-telemetry";

const VALID_RUN = {
  runId: "run_0123456789abcdef0123",
  revision: 2,
  graphRevision: "0123456789abcdef0123456789abcdef",
  status: "interaction_required",
  cursor: "location.onboarding.permission",
  pendingDirective: {
    directiveId: "locdirective_0123456789abcdef0123",
  },
};

describe("one-location-runtime-telemetry", () => {
  beforeEach(() => {
    clearLocationPerformanceEvidence();
    mockTrackOneLocationJourneyAction.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("captures non-granted permission outcomes and bridges metadata-only PLG events", () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

    markLocationPermissionResultObserved(VALID_RUN, "permission_denied", 120);

    expect(infoSpy).toHaveBeenCalledWith(
      "[ONE_LOCATION_TELEMETRY]",
      expect.objectContaining({
        event_id: "one.location.step_waiting",
        dimensions: expect.objectContaining({
          lifecycle: "failed",
          permission_outcome: "denied",
        }),
      }),
    );
    expect(mockTrackOneLocationJourneyAction).toHaveBeenCalledWith({
      action: "location_permission_requested",
      result: "expected_error",
      routeId: "one_location",
      entrySurface: "location_hub",
      targetType: "none",
    });
  });

  it("bridges run_failed and settlement_verified without forwarding run_id or PII", () => {
    vi.spyOn(console, "info").mockImplementation(() => {});

    const failedOk = logLocationRuntimeTelemetry({
      eventId: "one.location.run_failed",
      correlation: {
        run_id: VALID_RUN.runId,
        graph_revision: VALID_RUN.graphRevision,
      },
      count: 1,
      dimensions: {
        source: "run_settlement",
        lifecycle: "failed",
        run_status: "verified_failed",
        cursor: "location.onboarding.permission",
      },
    });
    const verifiedOk = logLocationRuntimeTelemetry({
      eventId: "one.location.settlement_verified",
      correlation: {
        run_id: VALID_RUN.runId,
        graph_revision: VALID_RUN.graphRevision,
      },
      count: 1,
      dimensions: {
        source: "run_settlement",
        lifecycle: "verified",
        run_status: "verified_succeeded",
        cursor: "location.onboarding.complete",
      },
    });

    expect(failedOk).toBe(true);
    expect(verifiedOk).toBe(true);
    expect(mockTrackOneLocationJourneyAction).toHaveBeenNthCalledWith(1, {
      action: "location_setup_started",
      result: "error",
      routeId: "one_location",
      entrySurface: "location_hub",
      targetType: "none",
    });
    expect(mockTrackOneLocationJourneyAction).toHaveBeenNthCalledWith(2, {
      action: "location_setup_started",
      result: "success",
      routeId: "one_location",
      entrySurface: "location_hub",
      targetType: "none",
    });
  });
});
