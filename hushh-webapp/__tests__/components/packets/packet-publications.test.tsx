import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ uid: "owner", ownerId: "owner", visibility: vi.fn(), setVisibility: vi.fn(), privateCatalog: vi.fn() }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { uid: state.uid }, userId: state.ownerId }) }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({ vaultOwnerToken: "vault-owner-token", isVaultUnlocked: true }) }));
vi.mock("@/lib/services/financial-packet-summary-service", () => ({ FinancialPacketSummaryService: state }));
vi.mock("@/lib/services/drive-packet-service", () => ({ DrivePacketService: { packets: state.privateCatalog } }));
vi.mock("next/navigation", () => ({ usePathname: () => "/one/profile" }));
vi.mock("@/lib/capacitor/session-privacy", () => ({ nativePrivacyObservation: () => ({ state: { appIsActive: true, shielded: false } }) }));
import { usePacketPublications, PacketPublicationsView } from "@/components/consent/packets/packet-publications";
import { useNativeConnectors } from "@/components/profile/use-native-connectors";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import type { ConnectorsPanelPresentation } from "@/components/agent/connectors-panel";
import type { NativeDrawerChoice } from "@/lib/capacitor/native-drawers";
const preference = { enabled: true, revision: 0, disclosure: "drive-financial-summary-default-v1" as const };
beforeEach(() => {
  vi.clearAllMocks(); state.uid = "owner"; state.ownerId = "owner";
  publishValidatedAuthSessionPrincipal({ firebaseUid: "owner", ownerId: "owner", accountGeneration: 0 });
  state.visibility.mockImplementation(async (_token, guard) => { guard(); return preference; });
  state.setVisibility.mockImplementation(async (_token, expected, enabled, guard) => { guard(); return { ...expected, enabled, revision: expected.revision + 1 }; });
});
afterEach(() => { cleanup(); advanceVaultSessionEpoch(); publishValidatedAuthSessionPrincipal(null); });
function Manager() { return <PacketPublicationsView model={usePacketPublications(true)} />; }
describe("@feature_drive_packets @trace_loop owner profile visibility", () => {
  it("reads one default-on preference and saves an explicit hide without Drive OAuth or a private catalog", async () => {
    const view = render(<Manager />);
    const toggle = await screen.findByRole("switch", { name: "Show on profile" });
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).toBeChecked();
    expect(screen.getAllByRole("switch")).toHaveLength(1);
    expect(screen.getByText("Financial packet details only. Files stay private.", { exact: true })).toBeInTheDocument();
    state.visibility.mockImplementation(async (_token, guard) => { guard(); return { ...preference, enabled: false, revision: 1 }; });
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(state.setVisibility).toHaveBeenCalledExactlyOnceWith("vault-owner-token", preference, false, expect.any(Function));
    expect(state.privateCatalog).not.toHaveBeenCalled();
    await waitFor(() => expect(toggle).toBeEnabled());
    view.unmount();
    render(<Manager />);
    const warmToggle = screen.getByRole("switch", { name: "Show on profile" });
    expect(warmToggle).not.toBeChecked();
    await waitFor(() => expect(warmToggle).toBeEnabled());
  });
  it("preserves explicit hidden on cold mount and cannot write before the authoritative preference arrives", async () => {
    let release!: (value: unknown) => void;
    state.visibility.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    render(<Manager />);
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    expect(state.setVisibility).not.toHaveBeenCalled();
    await act(async () => release({ ...preference, enabled: false, revision: 8 }));
    const toggle = await screen.findByRole("switch", { name: "Show on profile" });
    expect(toggle).toBeEnabled(); expect(toggle).not.toBeChecked();
    expect(state.setVisibility).not.toHaveBeenCalled();
  });
  it("rejects retired same-Firebase callbacks after the account generation changes", async () => {
    state.ownerId = `acct_${"1".repeat(32)}`;
    publishValidatedAuthSessionPrincipal({ firebaseUid: state.uid, ownerId: state.ownerId, accountGeneration: 1 });
    const { result, rerender } = renderHook(() => usePacketPublications(true));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    const retired = result.current.setEnabled;
    state.ownerId = `acct_${"2".repeat(32)}`;
    publishValidatedAuthSessionPrincipal({ firebaseUid: state.uid, ownerId: state.ownerId, accountGeneration: 2 });
    rerender(); await waitFor(() => expect(result.current.loaded).toBe(true));
    await act(async () => retired(false));
    expect(state.setVisibility).not.toHaveBeenCalled();
    expect(result.current.preference).toEqual(preference);
  });
  it("does not expose a previous owner's delayed preference", async () => {
    let release!: (value: unknown) => void;
    state.visibility.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const { result, rerender } = renderHook(() => usePacketPublications(true));
    await waitFor(() => expect(state.visibility).toHaveBeenCalledTimes(1));
    state.uid = "replacement"; state.ownerId = "replacement";
    publishValidatedAuthSessionPrincipal({ firebaseUid: "replacement", ownerId: "replacement", accountGeneration: 0 });
    state.visibility.mockImplementation(async (_token, guard) => { guard(); return { ...preference, revision: 3 }; });
    rerender(); await waitFor(() => expect(result.current.loaded).toBe(true));
    await act(async () => release({ ...preference, enabled: false, revision: 99 }));
    expect(result.current.preference).toEqual({ ...preference, revision: 3 });
    expect(state.setVisibility).not.toHaveBeenCalled();
  });
  it("dismisses a boxed loading-toast handle when its owner retires during a save", async () => {
    let settle!: (value: typeof preference) => void;
    state.setVisibility.mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }));
    const handle = Object.assign(246, { unwrap: async () => preference });
    const promise = vi.spyOn(morphyToast, "promise").mockReturnValueOnce(handle);
    const dismiss = vi.spyOn(morphyToast, "dismiss").mockImplementation(() => undefined);
    const { result, rerender, unmount } = renderHook(() => usePacketPublications(true));
    try {
      await waitFor(() => expect(result.current.loaded).toBe(true));
      act(() => { void result.current.setEnabled(false); });
      expect(promise).toHaveBeenCalledTimes(1);
      state.uid = "replacement"; state.ownerId = "replacement";
      publishValidatedAuthSessionPrincipal({ firebaseUid: "replacement", ownerId: "replacement", accountGeneration: 0 });
      rerender();
      expect(dismiss).toHaveBeenCalledWith(246);
      await act(async () => settle({ ...preference, enabled: false, revision: 1 }));
      await waitFor(() => expect(result.current.loaded).toBe(true));
      expect(result.current.preference).toEqual(preference);
      expect(state.setVisibility).toHaveBeenCalledTimes(1);
    } finally {
      unmount();
      await act(async () => settle?.({ ...preference, enabled: false, revision: 1 }));
      promise.mockRestore(); dismiss.mockRestore();
    }
  });
  it("offers the same single switch in disconnected native Drive details and rejects a retired owner's callback", async () => {
    const { result, rerender } = renderHook(() => {
      const publications = usePacketPublications(true);
      const model = { catalog: { status: "ready", groups: [], query: "" }, selectedConnector: { id: "google_drive", name: "Google Drive" }, detail: {
        kind: "drive", account: "Google Drive", status: "Not connected", connected: false, busy: false, message: "", actions: [], notes: [], files: [],
        background: null, selection: null, collection: null, groups: null, packets: { enabled: false }, publications,
        packet: { mutationPending: () => false }, trust: { mutationPending: () => false }, mutationPending: publications.mutationPending,
      } } as unknown as ConnectorsPanelPresentation;
      return useNativeConnectors(model, state.uid, true);
    });
    const visibilityRows = () => result.current.pages.flatMap(page => page.sections).flatMap(section => section.rows).filter(row => row.label === "Show on profile");
    await waitFor(() => expect(visibilityRows()[0]?.toggle).toBe(true));
    expect(visibilityRows()).toHaveLength(1);
    expect(visibilityRows()[0].options!.map(option => option.label)).toEqual(["On", "Off"]);
    expect(visibilityRows()[0].options![0].selected).toBe(true);
    // Swift Toggle dispatches index 1 for Off and index 0 for On.
    const off = visibilityRows()[0].options![1];
    await act(async () => result.current.rows.get(off.id)!({ rowId: off.id } as NativeDrawerChoice));
    await waitFor(() => expect(visibilityRows()[0].options![0].selected).toBe(false));
    expect(state.setVisibility).toHaveBeenLastCalledWith("vault-owner-token", preference, false, expect.any(Function));
    const on = visibilityRows()[0].options![0];
    await act(async () => result.current.rows.get(on.id)!({ rowId: on.id } as NativeDrawerChoice));
    await waitFor(() => expect(visibilityRows()[0].options![0].selected).toBe(true));
    expect(state.setVisibility).toHaveBeenLastCalledWith("vault-owner-token", { ...preference, enabled: false, revision: 1 }, true, expect.any(Function));
    state.setVisibility.mockClear();
    const retiredOff = visibilityRows()[0].options![1];
    const retired = result.current.rows.get(retiredOff.id)!;
    state.uid = "replacement"; state.ownerId = "replacement";
    publishValidatedAuthSessionPrincipal({ firebaseUid: "replacement", ownerId: "replacement", accountGeneration: 0 }); rerender();
    await act(async () => retired({ rowId: retiredOff.id } as NativeDrawerChoice));
    expect(state.setVisibility).not.toHaveBeenCalled(); expect(state.privateCatalog).not.toHaveBeenCalled();
  });
});
