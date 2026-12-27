import { beforeEach, expect, test, vi } from "vitest";

const service = vi.hoisted(() => ({
  getPermissionState: vi.fn(),
  captureCurrentPosition: vi.fn(),
  invalidateCapturedPosition: vi.fn(),
}));
vi.mock("@/lib/one-location/service", () => ({ OneLocationService: service }));
vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => false, getPlatform: () => "web" } }));

import { captureChatLocation, captureChatPublicLinkLocation } from "../location-chat-permission";

const point = { latitude: 1, longitude: 2, accuracyM: 20, capturedAt: new Date().toISOString(), sourcePlatform: "web" };
const timeout = () => Object.assign(new Error("Could not get your location."), { name: "LocationTimeoutError" });
const denied = () => Object.assign(new Error("Denied"), { name: "LocationPermissionDeniedError" });
const state = (value: string) => ({ state: value, precise: true, background: "foreground-only", locationServicesEnabled: true });

beforeEach(() => vi.resetAllMocks());

test("a first reading that ran out while the person answered the prompt is read again at once", async () => {
  service.getPermissionState.mockResolvedValueOnce(state("prompt")).mockResolvedValueOnce(state("granted"));
  service.captureCurrentPosition.mockRejectedValueOnce(timeout()).mockResolvedValueOnce(point);
  await expect(captureChatLocation()).resolves.toEqual({ point, reducedAccuracy: false });
  expect(service.captureCurrentPosition).toHaveBeenCalledTimes(2);
});

test("a refusal is never retried", async () => {
  service.getPermissionState.mockResolvedValueOnce(state("prompt"));
  service.captureCurrentPosition.mockRejectedValueOnce(denied());
  await expect(captureChatLocation()).rejects.toThrow("Denied");
  expect(service.captureCurrentPosition).toHaveBeenCalledOnce();
});

test("a device that already allowed Location gets no second silent attempt", async () => {
  service.getPermissionState.mockResolvedValueOnce(state("granted"));
  service.captureCurrentPosition.mockRejectedValueOnce(timeout());
  await expect(captureChatLocation()).rejects.toThrow("Could not get your location.");
  expect(service.captureCurrentPosition).toHaveBeenCalledOnce();
  expect(service.captureCurrentPosition).toHaveBeenCalledWith({
    maxAgeMs: 50_000,
    fastNetworkFallback: true,
  });
});

test("prompt permission state still requires a fresh measurement while granted state allows cached LocationBus fallback", async () => {
  service.getPermissionState.mockResolvedValueOnce(state("prompt"));
  service.captureCurrentPosition.mockResolvedValueOnce(point);
  await expect(captureChatLocation()).resolves.toEqual({ point, reducedAccuracy: false });
  expect(service.captureCurrentPosition).toHaveBeenCalledWith({
    maxAgeMs: 50_000,
    fastNetworkFallback: true,
    requireMeasurement: true,
  });
});

test("captureChatPublicLinkLocation matches /one/location 2-minute reuse and still refuses permission denial", async () => {
  service.getPermissionState.mockResolvedValueOnce(state("granted"));
  service.captureCurrentPosition.mockResolvedValueOnce(point);
  await expect(captureChatPublicLinkLocation()).resolves.toEqual({ point, reducedAccuracy: false });
  expect(service.captureCurrentPosition).toHaveBeenCalledWith({
    maxAgeMs: 120_000,
    fastNetworkFallback: true,
  });

  service.getPermissionState.mockResolvedValueOnce(state("denied"));
  service.captureCurrentPosition.mockRejectedValueOnce(denied());
  await expect(captureChatPublicLinkLocation()).rejects.toThrow("Denied");
  expect(service.invalidateCapturedPosition).toHaveBeenCalledOnce();
  expect(service.captureCurrentPosition).toHaveBeenCalledTimes(2);
});
