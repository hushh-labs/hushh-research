// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { LocalRelayControl } from "@/components/local-one/local-relay-control";
import {
  RELAY_SETTING_LABEL,
  type DesktopRelayBridge,
  type RelayStatus,
} from "@/lib/desktop/relay";

function makeStatus(overrides: Partial<RelayStatus> = {}): RelayStatus {
  return {
    enabled: false,
    openAtLogin: false,
    openAtLoginOffered: false,
    state: "unpaired",
    paired: false,
    pairing: null,
    eligibility: {
      eligible: true,
      reason: null,
      modelId: "gemma-4-test",
      speed: "fast",
    },
    tray: {
      supported: true,
      reason: null,
    },
    lastError: null,
    ...overrides,
  };
}

function makeBridge(initial: RelayStatus) {
  let statusListener: ((status: RelayStatus) => void) | null = null;
  let pairRequestedListener: (() => void) | null = null;
  const bridge: DesktopRelayBridge = {
    getStatus: vi.fn(async () => initial),
    onStatus: vi.fn((listener) => {
      statusListener = listener;
      return () => {
        statusListener = null;
      };
    }),
    onPairRequested: vi.fn((listener) => {
      pairRequestedListener = listener;
      return () => {
        pairRequestedListener = null;
      };
    }),
    setEnabled: vi.fn(async (enabled) => {
      const next = makeStatus({ ...initial, enabled, state: enabled ? "connecting" : "disabled" });
      statusListener?.(next);
      return next;
    }),
    setOpenAtLogin: vi.fn(async (openAtLogin) => {
      const next = makeStatus({ ...initial, openAtLogin, openAtLoginOffered: true });
      statusListener?.(next);
      return next;
    }),
    markOpenAtLoginOffered: vi.fn(async () => {
      const next = makeStatus({ ...initial, openAtLoginOffered: true });
      statusListener?.(next);
      return next;
    }),
    reconnect: vi.fn(async () => initial),
    pair: vi.fn(async () => makeStatus({ ...initial, paired: true, state: "disabled" })),
    unpair: vi.fn(async () => makeStatus({ ...initial, paired: false, enabled: false, state: "unpaired" })),
  };
  return {
    bridge,
    emitStatus: (next: RelayStatus) => statusListener?.(next),
    emitPairRequested: () => pairRequestedListener?.(),
  };
}

describe("LocalRelayControl", () => {
  beforeEach(() => {
    delete window.__HUSHH_DESKTOP__;
  });

  it("renders nothing when no desktop relay bridge is present", () => {
    const { container } = render(<LocalRelayControl />);
    expect(container.firstChild).toBeNull();
  });

  it("triggers pairing from the button and reacts to tray pair requests when unpaired", async () => {
    const onPair = vi.fn(async () => {});
    const { bridge, emitPairRequested } = makeBridge(makeStatus());
    render(<LocalRelayControl relay={bridge} onPair={onPair} />);

    expect(await screen.findByText(RELAY_SETTING_LABEL)).toBeTruthy();
    expect(screen.getByText("Not paired")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Pair computer" }));
    await waitFor(() => expect(onPair).toHaveBeenCalledWith(bridge));

    act(() => {
      emitPairRequested();
    });
    expect(
      await screen.findByText("Sign in and pair this computer to answer your phone."),
    ).toBeTruthy();
  });

  it("says why pairing failed without the names Electron adds", async () => {
    const { bridge } = makeBridge(makeStatus());
    const refuse = (message: string) =>
      vi.mocked(bridge.pair).mockRejectedValueOnce(new Error(`Error invoking remote method 'relay:pair': ${message}`));
    render(<LocalRelayControl relay={bridge} />);
    const pair = await screen.findByRole("button", { name: "Pair computer" });

    refuse("Error: One can’t be reached. Check your connection and try again.");
    fireEvent.click(pair);
    expect(await screen.findByText("One can’t be reached. Check your connection and try again.")).toBeTruthy();

    refuse("RelayKeyringError: Refusing plaintext keyring storage (basic_text).");
    fireEvent.click(pair);
    expect(await screen.findByText(/^One saves a pairing only in an encrypted keyring/)).toBeTruthy();
    expect(screen.queryByText(/remote method|basic_text/)).toBeNull();
  });

  it("toggles relay, disconnects, and offers open at login once", async () => {
    const pairedStatus = makeStatus({
      paired: true,
      enabled: true,
      state: "connected",
      openAtLogin: false,
      openAtLoginOffered: false,
      pairing: {
        deviceId: "tdv_1",
        podUrl: "wss://pod.example.hussh.ai",
        podKeyId: "pk_1",
        pairedAtMs: Date.now(),
      },
    });
    const { bridge } = makeBridge(pairedStatus);
    render(<LocalRelayControl relay={bridge} />);

    expect(await screen.findByText("Ready")).toBeTruthy();
    expect(screen.getByText(/Open at login so your phone/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(bridge.setOpenAtLogin).toHaveBeenCalledWith(true));

    fireEvent.click(screen.getByRole("switch", { name: RELAY_SETTING_LABEL }));
    await waitFor(() => expect(bridge.setEnabled).toHaveBeenCalledWith(false));

    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(bridge.unpair).toHaveBeenCalledTimes(1));
  });

  it("dismisses open at login once with Not now and shows reconnect on standby", async () => {
    const standbyStatus = makeStatus({
      paired: true,
      enabled: true,
      state: "standby",
      openAtLogin: false,
      openAtLoginOffered: false,
      tray: {
        supported: false,
        reason: "System tray is unavailable on this desktop. Closing One will stop phone answers.",
      },
      pairing: {
        deviceId: "tdv_1",
        podUrl: "wss://pod.example.hussh.ai",
        podKeyId: "pk_1",
        pairedAtMs: Date.now(),
      },
    });
    const { bridge } = makeBridge(standbyStatus);
    render(<LocalRelayControl relay={bridge} />);

    expect(await screen.findByText("Standby")).toBeTruthy();
    expect(
      screen.getByText(
        "System tray is unavailable on this desktop. Closing One will stop phone answers.",
      ),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    await waitFor(() => expect(bridge.markOpenAtLoginOffered).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    await waitFor(() => expect(bridge.reconnect).toHaveBeenCalledTimes(1));
  });
});
