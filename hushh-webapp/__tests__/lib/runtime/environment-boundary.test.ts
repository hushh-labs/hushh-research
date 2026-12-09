import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { preferencesClearMock, isNativePlatformMock } = vi.hoisted(() => ({
  preferencesClearMock: vi.fn().mockResolvedValue(undefined),
  isNativePlatformMock: vi.fn(() => false),
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: {
    isNativePlatform: isNativePlatformMock,
  },
}));

vi.mock("@capacitor/preferences", () => ({
  Preferences: {
    clear: preferencesClearMock,
  },
}));

import {
  ENVIRONMENT_BOUNDARY_INDEXED_DBS,
  RUNTIME_ENVIRONMENT_BOUNDARY_KEY,
  classifyRuntimeBackendLane,
  reconcileRuntimeEnvironmentBoundary,
  resetRuntimeEnvironmentBoundaryGuardForTests,
  resolveRuntimeEnvironmentBoundary,
} from "@/lib/runtime/environment-boundary";

describe("runtime environment boundary guard", () => {
  beforeEach(() => {
    resetRuntimeEnvironmentBoundaryGuardForTests();
    window.localStorage.clear();
    window.sessionStorage.clear();
    preferencesClearMock.mockClear();
    isNativePlatformMock.mockReturnValue(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("classifies UAT, Dark Production, Production, and Dev backend lanes consistently", () => {
    expect(classifyRuntimeBackendLane("https://uat.api.hushh.ai")).toBe("uat");
    expect(
      classifyRuntimeBackendLane(
        "https://consent-protocol-f2gsa4kfsq-uc.a.run.app",
      ),
    ).toBe("uat");
    expect(classifyRuntimeBackendLane("https://stage.api.hussh.ai")).toBe(
      "production",
    );
    expect(classifyRuntimeBackendLane("https://api.hushh.ai")).toBe(
      "production",
    );
    expect(classifyRuntimeBackendLane("https://stage.one.hussh.ai")).toBe(
      "production",
    );
    expect(classifyRuntimeBackendLane("http://localhost:8000")).toBe("dev");
  });

  it("keeps Dark Production and Public Production inside the same identity boundary", () => {
    const darkStage = resolveRuntimeEnvironmentBoundary({
      firebaseProjectId: "hushh-pda",
      backendUrl: "https://stage.api.hussh.ai",
    });
    const publicProd = resolveRuntimeEnvironmentBoundary({
      firebaseProjectId: "hushh-pda",
      backendUrl: "https://api.hushh.ai",
    });
    const uat = resolveRuntimeEnvironmentBoundary({
      firebaseProjectId: "hushh-pda-uat",
      backendUrl: "https://uat.api.hushh.ai",
    });

    expect(darkStage).toBe("hushh-pda|production");
    expect(publicProd).toBe("hushh-pda|production");
    expect(uat).toBe("hushh-pda-uat|uat");
  });

  it("clears localStorage, sessionStorage, Preferences, and IndexedDB when switching from UAT to Dark Production", () => {
    isNativePlatformMock.mockReturnValue(true);
    const deleteDbMock = vi.fn();
    Object.defineProperty(globalThis, "indexedDB", {
      value: { deleteDatabase: deleteDbMock },
      configurable: true,
    });

    window.localStorage.setItem(
      RUNTIME_ENVIRONMENT_BOUNDARY_KEY,
      "hushh-pda-uat|uat",
    );
    window.localStorage.setItem(
      "hushh.one_setup_complete.v1.shared-uid",
      "1",
    );
    window.sessionStorage.setItem("vault_check:shared-uid", "true");

    const result = reconcileRuntimeEnvironmentBoundary({
      firebaseProjectId: "hushh-pda",
      backendUrl: "https://stage.api.hussh.ai",
      force: true,
    });

    expect(result).toEqual({
      reset: true,
      previous: "hushh-pda-uat|uat",
      current: "hushh-pda|production",
    });
    expect(
      window.localStorage.getItem("hushh.one_setup_complete.v1.shared-uid"),
    ).toBeNull();
    expect(window.sessionStorage.getItem("vault_check:shared-uid")).toBeNull();
    expect(
      window.localStorage.getItem(RUNTIME_ENVIRONMENT_BOUNDARY_KEY),
    ).toBe("hushh-pda|production");
    expect(preferencesClearMock).toHaveBeenCalledTimes(1);
    for (const dbName of ENVIRONMENT_BOUNDARY_INDEXED_DBS) {
      expect(deleteDbMock).toHaveBeenCalledWith(dbName);
    }
  });

  it("preserves persisted state across Dark Production to Public Production upgrades", () => {
    window.localStorage.setItem(
      RUNTIME_ENVIRONMENT_BOUNDARY_KEY,
      "hushh-pda|production",
    );
    window.localStorage.setItem("hushh.one_setup_complete.v1.prod-uid", "1");

    const result = reconcileRuntimeEnvironmentBoundary({
      firebaseProjectId: "hushh-pda",
      backendUrl: "https://api.hushh.ai",
      force: true,
    });

    expect(result.reset).toBe(false);
    expect(
      window.localStorage.getItem("hushh.one_setup_complete.v1.prod-uid"),
    ).toBe("1");
    expect(preferencesClearMock).not.toHaveBeenCalled();
  });
});
