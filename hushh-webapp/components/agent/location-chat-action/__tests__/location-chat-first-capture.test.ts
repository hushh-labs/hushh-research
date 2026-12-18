import { beforeEach, expect, test, vi } from "vitest";

const service = vi.hoisted(() => ({
  getPermissionState: vi.fn(),
  captureCurrentPosition: vi.fn(),
  invalidateCapturedPosition: vi.fn(),
}));
vi.mock("@/lib/one-location/service", () => ({ OneLocationService: service }));
vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => false, getPlatform: () => "web" } }));

import { captureChatLocation } from "../location-chat-permission";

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
});
