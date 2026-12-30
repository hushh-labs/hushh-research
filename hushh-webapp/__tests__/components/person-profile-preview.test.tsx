import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  user: { uid: "viewer", getIdToken: vi.fn(async () => "token") } as { uid: string; getIdToken: () => Promise<string> } | null,
  pathname: "/one/location", search: "action=share&step=people", generation: 1,
  resolve: vi.fn(), api: vi.fn(), push: vi.fn(),
}));
vi.mock("next/navigation", () => ({ usePathname: () => state.pathname, useSearchParams: () => new URLSearchParams(state.search), useRouter: () => ({ push: state.push }) }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: state.user }) }));
vi.mock("@/lib/auth/session-owner", () => ({ getAuthSessionGeneration: () => state.generation, subscribeAuthSessionGeneration: () => () => {} }));
vi.mock("@/lib/services/connections-service", () => ({ ConnectionsService: { getPersonContext: state.resolve } }));
vi.mock("@/lib/services/api-service", () => ({ ApiService: { apiFetch: state.api } }));
vi.mock("@/lib/pkm/live-activity/live-activity-journal", () => ({ recordLiveActivity: vi.fn(), snapshotLiveActivityOwner: () => null }));
vi.mock("@/lib/capacitor/native-navigation", () => ({ useNativeNavigationOverlayRef: (ref: unknown) => ref }));
vi.mock("@/components/connections/person-profile-page", () => ({ PersonProfilePage: ({ personRef, onNetworkReady }: { personRef: string; onNetworkReady?: () => void }) => {
  const [request, setRequest] = useState(false);
  useEffect(() => { onNetworkReady?.(); }, [onNetworkReady]);
  return <><h2>Profile {personRef}</h2><button data-voice-control-id="person-network-connections" type="button" onClick={() => openPersonProfilePreview({ personRef, networkList: "connections" })}>View connections</button><button type="button" onClick={() => setRequest(true)}>Request information</button>
    <Dialog open={request} onOpenChange={setRequest}><DialogContent><DialogTitle>Review request</DialogTitle></DialogContent></Dialog></>;
} }));
vi.mock("@/components/connect/network-people-list", () => ({ NetworkPeopleList: ({ mode, onReady }: { mode: string; onReady?: () => void }) => {
  useEffect(() => { onReady?.(); }, [onReady]);
  return <h2>Network {mode}</h2>;
} }));

import { ConnectTypeScale } from "@hushh/morphy/ui/connect-type-scale";
import { PersonProfilePreview } from "@/components/connections/person-profile-preview";
import { ConnectionPersonAvatar } from "@/components/connections/connection-person-avatar";
import { PersonSelectionSurface } from "@/components/connections/person-selection-surface";
import { SettingsRow } from "@/components/app-ui/settings-ui";
import { PersonProfileLink } from "@/components/connections/person-profile-link";
import { dismissTopmostOverlay } from "@/lib/navigation/back-layers";
import { openPersonProfilePreview } from "@/lib/connections/person-profile-preview";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";

function Source({ settings = false }: { settings?: boolean }) {
  const [selected, setSelected] = useState(false);
  const [query, setQuery] = useState("");
  const avatar = <ConnectionPersonAvatar label="Aarav" userId="peer-uid" />;
  return <><input aria-label="Search connections" value={query} onChange={event => setQuery(event.target.value)} />
    {settings ? <SettingsRow leadingInteractive leading={avatar} title="Aarav" ariaLabel="Select Aarav" ariaPressed={selected} onClick={() => setSelected(!selected)} />
      : <PersonSelectionSurface aria-label="Select Aarav" aria-pressed={selected} onClick={() => setSelected(!selected)}>{avatar}<span>Aarav</span></PersonSelectionSurface>}
    <PersonProfilePreview /></>;
}

describe("person profile return memory @feature_connected_profiles @trace_loop", () => {
  beforeEach(() => {
    state.user = { uid: "viewer", getIdToken: vi.fn(async () => "token") };
    state.pathname = "/one/location"; state.search = "action=share&step=people"; state.generation = 1;
    state.resolve.mockReset().mockResolvedValue({ person: { userId: "peer-uid", publicPersonRef: "public-peer" } });
    state.push.mockReset();
  });
  afterEach(() => { cleanup(); window.history.replaceState(null, "", "/"); });

  it.each(["peer-uid", "different-person"])("resolves UID-only portraits and redirects directly to the profile page (%s)", async responseUid => {
    const { ConnectionsService } = await vi.importActual<typeof import("@/lib/services/connections-service")>("@/lib/services/connections-service");
    state.api.mockResolvedValue(new Response(JSON.stringify({ person: { userId: responseUid, publicPersonRef: "public-peer", displayName: "Aarav", photoUrl: null, email: null, relationship: "connected" }, request: null })));
    state.resolve.mockImplementation(ConnectionsService.getPersonContext);
    render(<Source />);
    fireEvent.click(screen.getByRole("button", { name: "View Aarav's profile" }));
    if (responseUid === "peer-uid") {
      await waitFor(() => expect(state.push).toHaveBeenCalledWith("/people/public-peer?from=%2Fone%2Flocation%3Faction%3Dshare%26step%3Dpeople"));
    } else {
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(state.push).not.toHaveBeenCalled();
    }
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(state.api).toHaveBeenCalledWith("/api/one/connections/peer-uid/context", expect.objectContaining({ cache: "no-store", headers: expect.objectContaining({ Authorization: "Bearer token" }) }));
  });

  it("redirects direct profile clicks without opening a dialog", () => {
    render(<><ConnectTypeScale><button onClick={event => openPersonProfilePreview({ personRef: "public-peer" }, event.currentTarget)}>Open scoped profile</button></ConnectTypeScale><PersonProfilePreview /></>);
    fireEvent.click(screen.getByRole("button", { name: "Open scoped profile" }));
    expect(state.push).toHaveBeenCalledWith("/people/public-peer?from=%2Fone%2Flocation%3Faction%3Dshare%26step%3Dpeople");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each([true, false])("scopes the network list portal only for a Calendar-origin preview (%s)", async calendar => {
    render(<PersonProfilePreview />);
    act(() => {
      openPersonProfilePreview({ personRef: "public-peer", networkList: "connections", ...(calendar && { presentation: "calendar" }) });
    });
    await screen.findByRole("heading", { name: "Network connections" });
    const dialog = screen.getByRole("dialog");
    if (calendar) expect(dialog).toHaveAttribute("data-connect-type-scale", "page");
    else expect(dialog).not.toHaveAttribute("data-connect-type-scale");
  });

  it("retains normal profile navigation when no preview host accepts the link", () => {
    render(<PersonProfileLink href="/people/11111111-1111-4111-8111-111111111111">View profile</PersonProfileLink>);
    let intercepted: boolean | undefined;
    document.addEventListener("click", event => {
      intercepted = event.defaultPrevented;
      event.preventDefault(); // The browser owns navigation; keep this jsdom fixture in place.
    }, { once: true });
    fireEvent.click(screen.getByRole("link", { name: "View profile" }));
    expect(intercepted).toBe(false);
  });

  it.each([false, true])("redirects avatar clicks directly without nesting buttons (settings %s)", async settings => {
    const { container } = render(<Source settings={settings} />);
    const select = screen.getByRole("button", { name: "Select Aarav" });
    fireEvent.click(select);
    const avatar = screen.getByRole("button", { name: "View Aarav's profile" });
    fireEvent.click(avatar);
    await waitFor(() => expect(state.resolve).toHaveBeenCalledWith({ idToken: "token", counterpartUserId: "peer-uid" }));
    await waitFor(() => expect(state.push).toHaveBeenCalledWith("/people/public-peer?from=%2Fone%2Flocation%3Faction%3Dshare%26step%3Dpeople"));
    expect(container.querySelector("button button, a button")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("coalesces rapid network list Back taps into one owned traversal", async () => {
    const originState = window.history.state;
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    try {
      render(<Source />);
      act(() => { openPersonProfilePreview({ personRef: "public-peer", networkList: "connections" }); });
      await screen.findByRole("heading", { name: "Network connections" });
      const close = screen.getByRole("button", { name: "Back to previous screen" });
      fireEvent.click(close); fireEvent.click(close);
      expect(back).toHaveBeenCalledOnce();
      act(() => {
        window.history.replaceState(originState, "");
        window.dispatchEvent(new PopStateEvent("popstate", { state: originState }));
      });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    } finally { back.mockRestore(); }
  });

  it("unwinds repeated network list visits in one dialog without growing the URL", async () => {
    render(<Source />);
    const originalUrl = window.location.href;
    for (const identity of [
      { personRef: "public-peer", networkList: "connections" as const },
      { personRef: "second", networkList: "mutuals" as const },
    ]) {
      act(() => { expect(openPersonProfilePreview(identity)).toBe(true); });
      expect(screen.getAllByRole("dialog")).toHaveLength(1);
      expect(window.location.href).toBe(originalUrl);
    }
    await screen.findByRole("heading", { name: "Network mutuals" });
    act(() => { dismissTopmostOverlay(); });
    await screen.findByRole("heading", { name: "Network connections" });
    fireEvent.click(screen.getByRole("button", { name: "Back to previous screen" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("retires known Forward visits across same-account reauthentication", async () => {
    const { rerender } = render(<Source />);
    act(() => { openPersonProfilePreview({ personRef: "public-peer", networkList: "connections" }); });
    await screen.findByRole("heading", { name: "Network connections" });
    fireEvent.click(screen.getByRole("button", { name: "Back to previous screen" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    state.generation++;
    rerender(<Source />);
    act(() => { window.history.forward(); });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps the network list dialog intact when Back unwinds a route-origin visit", async () => {
    state.pathname = "/people/route-origin"; state.search = "";
    render(<Source />);
    const source = screen.getByRole("button", { name: "View Aarav's profile" });
    source.focus();
    act(() => { openPersonProfilePreview({ personRef: "route-origin", networkList: "connections" }, source); });
    await screen.findByRole("heading", { name: "Network connections" });
    act(() => { dismissTopmostOverlay(); });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(source).toHaveFocus();
  });

  it("ignores a late identity response after changing the account", async () => {
    let finish!: (value: unknown) => void;
    state.resolve.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const { rerender } = render(<Source />);
    fireEvent.click(screen.getByRole("button", { name: "View Aarav's profile" }));
    await waitFor(() => expect(state.resolve).toHaveBeenCalled());
    state.user = { uid: "another-owner", getIdToken: vi.fn(async () => "another-token") }; state.generation++;
    rerender(<Source />);
    await act(async () => finish({ person: { publicPersonRef: "old-owner-peer" } }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(state.push).not.toHaveBeenCalled();
  });

  it("keeps the source available after a failed lookup and does not open a dialog on route return", async () => {
    state.resolve.mockRejectedValue(new Error("Unavailable"));
    const { rerender } = render(<Source />);
    fireEvent.click(screen.getByRole("button", { name: "View Aarav's profile" }));
    await waitFor(() => expect(state.resolve).toHaveBeenCalled());
    expect(state.push).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
    state.pathname = "/connect"; rerender(<Source />);
    state.pathname = "/one/location"; rerender(<Source />);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
