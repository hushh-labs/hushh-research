// @vitest-environment jsdom

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { beginMotion } from "@hushh/morphy/physics/motion-activity";

import { AppTopShell } from "@/components/app-ui/top-app-bar";
import type { TopShellRouteModel } from "@/components/app-ui/top-shell-metrics";

const mocks = vi.hoisted(() => ({
  pathname: "/one",
  search: "",
  auth: {
    isAuthenticated: true,
    user: { uid: "owner-1", displayName: "Owner One" },
    userId: "owner-1",
    loading: false,
    sessionVerificationRequired: false,
  },
  vault: {
    isVaultUnlocked: true,
  },
  peekVaultPresence: vi.fn<() => boolean | null>(() => true),
  checkVault: vi.fn(async () => true),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => mocks.pathname,
  useSearchParams: () => new URLSearchParams(mocks.search),
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => mocks.auth }));
vi.mock("@/hooks/use-effective-avatar-url", () => ({ useEffectiveAvatarUrl: () => null }));
vi.mock("@/lib/auth/use-session-chrome-suppression", () => ({
  useSessionChromeSuppressed: () => false,
  useSessionChromeSuppression: () => {},
}));
vi.mock("@/components/vault/vault-unlock-dialog", () => ({
  VaultUnlockDialog: () => null,
}));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => mocks.vault }));
vi.mock("@/lib/services/vault-service", () => ({
  VaultService: {
    peekVaultPresence: mocks.peekVaultPresence,
    checkVault: mocks.checkVault,
  },
}));
vi.mock("@/lib/persona/persona-context", () => ({
  usePersonaState: () => ({
    activePersona: "investor",
    riaCapability: "none",
    riaEntryRoute: "/ria",
    switchPersona: vi.fn(),
  }),
}));
vi.mock("@/lib/stores/finance-session-store", () => ({
  useKaiSession: (selector: (s: { lastAgentSectionId: null; lastKaiPath: string; lastRiaPath: string }) => unknown) =>
    selector({ lastAgentSectionId: null, lastKaiPath: "/kai", lastRiaPath: "/ria" }),
}));
vi.mock("@/lib/capacitor/native-presentation-regions", () => ({
  useNativePresentationRegions: () => {},
}));
vi.mock("@/components/dashboard/one-agent-presence", () => ({
  OneAgentWake: () => null,
}));
vi.mock("@/components/app-ui/open-profile-action", () => ({
  OpenProfileAction: () => <button type="button">Profile</button>,
}));
vi.mock("@/components/app-ui/ambient-chrome-mask", () => ({
  AmbientChromeMask: ({ className }: { className?: string }) => (
    <div className={`ambient-chrome-mask ambient-chrome-mask--top ${className ?? ""}`} />
  ),
}));
vi.mock("@/components/app-ui/top-bar-route-extension", () => ({
  resolveTopShellFrameMaxWidth: () => "55rem",
  TopBarRouteExtensionHost: () => null,
  useActiveTopBarRouteExtensionWidth: () => null,
}));
vi.mock("@/components/app-ui/top-bar-route-accessory", () => ({
  TopBarRouteAccessoryHost: () => null,
}));

function makeDashboardModel(): TopShellRouteModel {
  return {
    mode: "bar",
    brand: "one",
    navigation: {
      pathname: "/one",
      search: "",
      routeId: "one_home",
    },
    tabs: {
      id: "none",
      label: "",
      queryParam: null,
      activeValue: "",
      tabs: [],
    },
  } as unknown as TopShellRouteModel;
}

describe("AppTopShell Back-from-Chat restyle avoidance", () => {
  let frames: FrameRequestCallback[];

  beforeEach(() => {
    frames = [];
    mocks.pathname = "/one";
    mocks.search = "";
    mocks.vault.isVaultUnlocked = true;
    mocks.peekVaultPresence.mockReturnValue(true);
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    });
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      frames.push(cb);
      return frames.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    document.documentElement.style.removeProperty("--top-chrome-progress");
    document.documentElement.style.removeProperty("--top-chrome-collapse-px");
  });

  function flushFrames() {
    const due = frames.splice(0, frames.length);
    act(() => {
      for (const cb of due) cb(performance.now());
    });
  }

  it("defers initial layout reads off commit and performs zero no-op rest writes on mount and unmount", () => {
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 120, 390, 56),
    );
    const setPropertySpy = vi.spyOn(CSSStyleDeclaration.prototype, "setProperty");
    const removePropertySpy = vi.spyOn(CSSStyleDeclaration.prototype, "removeProperty");

    const endMotion = beginMotion();
    const view = render(
      <div data-app-shell-root="true">
        <AppTopShell model={makeDashboardModel()} />
        <div data-retained-tab-pane="dashboard">
          <div data-app-scroll-root="true">
            <header data-slot="page-header" data-page-primary="true">Dashboard</header>
            <div data-top-chrome-collapse-consumer="" />
          </div>
        </div>
      </div>,
    );

    // Zero synchronous forced layout reads during React commit (attach).
    expect(rectSpy).not.toHaveBeenCalled();
    // Zero no-op "--top-chrome-progress: 0" / "--top-chrome-collapse-px: 0px" writes.
    expect(
      setPropertySpy.mock.calls.filter(
        ([name]) => name === "--top-chrome-progress" || name === "--top-chrome-collapse-px",
      ),
    ).toHaveLength(0);

    // While transition motion is active, nothing measures yet.
    flushFrames();
    expect(rectSpy).not.toHaveBeenCalled();

    // Once motion ends and the post-paint frame runs, it measures cleanly and still writes nothing at rest.
    act(() => {
      endMotion();
    });
    flushFrames();
    expect(rectSpy).toHaveBeenCalled();
    expect(
      setPropertySpy.mock.calls.filter(
        ([name]) => name === "--top-chrome-progress" || name === "--top-chrome-collapse-px",
      ),
    ).toHaveLength(0);

    // Unmounting at rest writes/removes nothing on documentElement.
    const rootSetCallsBefore = setPropertySpy.mock.calls.length;
    const rootRemoveCallsBefore = removePropertySpy.mock.calls.length;
    view.unmount();
    expect(setPropertySpy.mock.calls.length).toBe(rootSetCallsBefore);
    expect(removePropertySpy.mock.calls.length).toBe(rootRemoveCallsBefore);
  });

  it("tracks scroll collapse, restores cleanly at scroll top, and flips primaryHeaderOutOfView", () => {
    let headerBottom = 140;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.matches('[data-slot="page-header"][data-page-primary="true"]')) {
        return new DOMRect(0, headerBottom - 40, 390, 40);
      }
      if (this.matches('[data-testid="app-top-shell-layout"]')) {
        return new DOMRect(0, 0, 390, 60);
      }
      if (this.matches('[data-testid="top-app-bar-row"]')) {
        return new DOMRect(0, 0, 390, 56);
      }
      return new DOMRect(0, 0, 390, 56);
    });

    const { container } = render(
      <div data-app-shell-root="true">
        <AppTopShell model={makeDashboardModel()} />
        <div data-retained-tab-pane="dashboard">
          <div data-app-scroll-root="true">
            <header data-slot="page-header" data-page-primary="true">Dashboard</header>
            <div data-top-chrome-collapse-consumer="" />
          </div>
        </div>
      </div>,
    );

    const scrollRoot = container.querySelector<HTMLElement>('[data-app-scroll-root="true"]')!;
    const shellLayout = screen.getByTestId("app-top-shell-layout");
    const consumer = container.querySelector<HTMLElement>("[data-top-chrome-collapse-consumer]")!;

    flushFrames();
    expect(shellLayout.style.getPropertyValue("--top-chrome-progress")).toBe("");
    expect(screen.queryByTestId("top-app-bar-title")).toBeNull();

    // Scroll down past the primary header so collapse progresses and title chip appears.
    Object.defineProperty(scrollRoot, "scrollTop", { configurable: true, writable: true, value: 84 });
    headerBottom = 20;
    act(() => {
      scrollRoot.dispatchEvent(new Event("scroll"));
    });
    expect(shellLayout.style.getPropertyValue("--top-chrome-progress")).toBe("1");
    expect(shellLayout.style.getPropertyValue("--top-chrome-collapse-px")).toBe("56px");
    expect(consumer.style.getPropertyValue("--top-chrome-collapse-px")).toBe("56px");
    expect(screen.getByTestId("top-app-bar-title")).toHaveTextContent("Dashboard");

    // Scroll back to top: inline collapse tokens are removed cleanly back to CSS defaults.
    scrollRoot.scrollTop = 0;
    headerBottom = 140;
    act(() => {
      scrollRoot.dispatchEvent(new Event("scroll"));
    });
    expect(shellLayout.style.getPropertyValue("--top-chrome-progress")).toBe("");
    expect(shellLayout.style.getPropertyValue("--top-chrome-collapse-px")).toBe("");
    expect(consumer.style.getPropertyValue("--top-chrome-collapse-px")).toBe("");
    expect(screen.queryByTestId("top-app-bar-title")).toBeNull();
  });
});
