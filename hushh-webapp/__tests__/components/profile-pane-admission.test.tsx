import { pull } from "./profile-pane-gesture-fixture";
import { registerBackLayer } from "@/lib/navigation/back-layers";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useLayoutEffect, useRef, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProfilePane } from "@/components/app-ui/profile-pane";
import { previewProfilePane } from "@/lib/navigation/profile-pane";
import { sampleClosedFormSpring, SPRING_PRESETS } from "@hushh/morphy/physics/closed-form-spring";
import { installAnimationStub } from "./drawer-motion-test-kit";

const vault = vi.hoisted(() => ({ isVaultUnlocked: false }));
const native = vi.hoisted(() => ({ enabled: false, scoreSupported: true }));
vi.mock("@/lib/capacitor/native-presentation-policy", () => ({ customNativePresentationEnabled: () => native.enabled }));
vi.mock("@/lib/capacitor/native-drawers", async (original) => ({
  ...await original<typeof import("@/lib/capacitor/native-drawers")>(),
  nativeDrawersPlatformEligible: () => native.enabled,
  nativeDrawers: () => ({
    getCapabilities: async () => ({ profileNetWorthScore: native.scoreSupported }),
  }),
}));
const url = vi.hoisted(() => ({
  pathname: "/",
  query: "profile_pane=1&profile_panel=preferences",
  pathnameReads: 0,
  searchReads: 0,
}));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => vault }));
vi.mock("next/navigation", () => ({
  usePathname: () => {
    url.pathnameReads += 1;
    return url.pathname;
  },
  useSearchParams: () => {
    url.searchReads += 1;
    return new URLSearchParams(url.query);
  },
}));
const profilePage = vi.hoisted(() => ({ renders: 0 }));
vi.mock("@/components/profile/profile-workspace-page", () => ({
  ProfilePage: ({ paneLocation, nativeMenuOpen }: { paneLocation?: { panel: string | null }; nativeMenuOpen?: boolean }) => {
    profilePage.renders += 1;
    return (
      <div data-testid="pane-body" data-panel={paneLocation?.panel ?? "root"} data-native-open={nativeMenuOpen}>
        Preferences content
      </div>
    );
  },
}));

// Animation frames run only when a test paints one, so a test can tell what
// the pane committed for the frame that starts its slide.
let pendingFrames = new Map<number, FrameRequestCallback>();
let nextFrameId = 1;
let springs: ReturnType<typeof installAnimationStub>;
beforeEach(() => {
  springs = installAnimationStub();
  native.enabled = false;
  native.scoreSupported = true;
  vault.isVaultUnlocked = false;
  url.pathname = "/";
  url.query = "profile_pane=1&profile_panel=preferences";
  url.pathnameReads = 0;
  url.searchReads = 0;
  pendingFrames = new Map();
  profilePage.renders = 0;
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    const id = nextFrameId++;
    pendingFrames.set(id, callback);
    return id;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    pendingFrames.delete(id);
  });
});

it("closes the native presentation with its browser entry even while the shell's open prop lags", async () => {
  native.enabled = true;
  vault.isVaultUnlocked = true;
  window.history.replaceState({ __hushhProfilePane: { depth: 2, parentPanel: null } }, "", "/one?profile_pane=1&profile_panel=preferences");
  const view = render(<ProfilePane open onOpenChange={vi.fn()} />);
  expect(await screen.findByTestId("pane-body")).toHaveAttribute("data-native-open", "true");
  // Native capability admission crosses an async boundary; flush its React work
  // before asserting the browser entry's committed close state.
  await act(async () => {
    window.history.replaceState(null, "", "/one");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  expect(screen.getByTestId("pane-body")).toHaveAttribute("data-native-open", "false");
  view.unmount();
});
afterEach(() => {
  springs.restore();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function paintFrame() {
  const callbacks = [...pendingFrames.values()];
  pendingFrames.clear();
  act(() => {
    for (const callback of callbacks) callback(performance.now());
  });
}

function paintFirstFrames() {
  paintFrame();
  paintFrame();
}

it("uses the React Profile renderer for an older native drawer", async () => {
  native.enabled = true;
  native.scoreSupported = false;
  vault.isVaultUnlocked = true;
  const view = render(<ProfilePane open owner="owner-a" onOpenChange={vi.fn()} />);
  await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
  paintFirstFrames();
  expect(await screen.findByTestId("pane-body")).not.toHaveAttribute("data-native-open");
  view.unmount();
});

it("keeps the drag preview inert and does not mount protected Profile content before admission", () => {
  vi.useFakeTimers();
  vault.isVaultUnlocked = true;
  const change = vi.fn();
  const view = render(<ProfilePane open={false} owner="owner-a" onOpenChange={change} />);
  const preview = view.container.querySelector<HTMLElement>("[data-profile-preview]")!;
  Object.defineProperty(preview, "offsetWidth", { value: 390 });
  act(() => previewProfilePane({ phase: "drag", distance: 80 }));
  expect(preview.hidden).toBe(false);
  expect(preview.style.transform).toBe("translate3d(310px,0,0)");
  expect(preview).toHaveAttribute("inert");
  expect(preview).toHaveAttribute("aria-hidden", "true");
  expect(profilePage.renders).toBe(0);
  expect(change).not.toHaveBeenCalled();
  act(() => previewProfilePane({ phase: "cancel", distance: 80 }));
  // Re-grab the cancel spring 60 ms in: the pane continues from where it is drawn.
  const cancelSpring = springs.animations.find((animation) => animation.element === preview)!;
  expect(cancelSpring.keyframes[0]!.transform).toBe("translate3d(310px,0,0)");
  expect(cancelSpring.keyframes.at(-1)!.transform).toBe("translate3d(390px,0,0)");
  cancelSpring.currentTime = 60;
  const drawn = sampleClosedFormSpring(310, 390, 0.06, { ...SPRING_PRESETS.drawer, initialVelocity: 0 }).value;
  act(() => previewProfilePane({ phase: "drag", distance: 10 }));
  expect(preview.style.transform).toBe(`translate3d(${drawn - 10}px,0,0)`);
  springs.finishAnimations();
  expect(preview.hidden).toBe(false); // Old cancellation cannot clear a re-grab.
  act(() => previewProfilePane({ phase: "commit", distance: 80, velocity: -900 }));
  springs.finishAnimations();
  expect(preview.hidden).toBe(true); // An unadmitted request cannot strand a shell.
  act(() => previewProfilePane({ phase: "drag", distance: 90 }));
  view.rerender(<ProfilePane open={false} owner="owner-b" onOpenChange={change} />);
  expect(preview.hidden).toBe(true);
  expect(profilePage.renders).toBe(0);
});

it("tracks an owned Profile close without moving the page and commits exactly once", () => {
  vi.useFakeTimers();
  vault.isVaultUnlocked = true;
  const close = vi.fn();
  const computedStyle = window.getComputedStyle.bind(window);
  vi.spyOn(window, "getComputedStyle").mockImplementation((node) => {
    const style = computedStyle(node);
    return new Proxy(style, { get: (target, key) => key === "animationName" && node.getAttribute("data-slot") === "sheet-content"
      ? node.getAttribute("data-state") === "closed" ? "stationary-side-frame-exit" : "stationary-side-frame-enter"
      : Reflect.get(target, key, target) });
  });
  let reopen = () => {};
  function ControlledPane() {
    const [open, setOpen] = useState(true);
    useLayoutEffect(() => { reopen = () => setOpen(true); }, []);
    return <ProfilePane open={open} onOpenChange={(next) => { close(next); setOpen(next); }} />;
  }
  const view = render(<ControlledPane />);
  const frame = screen.getByTestId("profile-pane");
  const panel = frame;
  Object.defineProperty(panel, "offsetWidth", { value: 390 });
  const title = panel;
  const scrim = document.querySelector<HTMLElement>('[data-slot="sheet-overlay"]')!;
  pull("touchstart", title, 100, 150, 0);
  pull("touchmove", title, 150, 152, 120);
  // A move only records the finger; the frame writes it, minus the 10 px slop.
  expect(panel.style.transform).toBe("");
  act(() => vi.advanceTimersByTime(16)); // Fake timers own animation frames here.
  expect(panel.style.transform).toBe("translate3d(40px, 0, 0)");
  expect(panel.style.transition).toBe("none");
  expect(frame.style.transform).toBe("translate3d(40px, 0, 0)");
  expect(screen.getByRole("heading").closest('[data-testid="profile-pane"]')).toBe(panel);
  expect(Number(scrim.style.opacity)).toBeCloseTo(1 - 40 / 390);
  expect(document.body.style.transform).toBe("");
  expect(close).not.toHaveBeenCalled();
  pull("touchend", title, 205, 153, 240);
  pull("touchend", title, 205, 153, 240);
  expect(close).toHaveBeenCalledExactlyOnceWith(false);
  // Dismissal continues the finger on the drawer spring, fully off screen.
  expect(panel.dataset.profilePull).toBe("spring");
  expect(panel).toHaveAttribute("data-state", "closed");
  const exit = springs.animations.filter((animation) => animation.element === panel).at(-1)!;
  expect(exit.keyframes[0]!.transform).toBe("translate3d(40px, 0, 0)");
  expect(exit.keyframes.at(-1)!.transform).toBe(`translate3d(${window.innerWidth}px, 0, 0)`);
  act(() => reopen());
  expect(exit.cancelled).toBe(true);
  expect(panel).toHaveAttribute("data-state", "open");
  expect(panel.style.transform).toBe("translate3d(0px, 0, 0)");
  springs.finishAnimations();
  expect(panel).toHaveAttribute("data-profile-pull", "settled");
  expect(panel.style.transform).toBe("");
  expect(panel.dataset.sidePaneLanded).toBeUndefined();
  // A finished close rests off screen at once instead of replaying the CSS exit.
  pull("touchstart", title, 100, 150, 400);
  pull("touchmove", title, 150, 152, 520);
  act(() => vi.advanceTimersByTime(16));
  pull("touchend", title, 205, 153, 640);
  springs.finishAnimations();
  expect(panel).toHaveAttribute("data-state", "closed");
  expect(panel).not.toHaveAttribute("data-profile-pull");
  expect(panel.dataset.sidePaneLanded).toBe("true");
  expect(scrim.dataset.sidePaneLanded).toBe("true");
  act(() => vi.advanceTimersByTime(50));
  expect(panel.dataset.sidePaneLanded).toBeUndefined();
  view.unmount();
  expect(panel.style.transform).toBe("");
});

it("freezes a re-grab at its current rendered position before the next movement", () => {
  vi.useFakeTimers();
  vault.isVaultUnlocked = true;
  const close = vi.fn();
  const view = render(<ProfilePane open onOpenChange={close} />);
  const panel = screen.getByTestId("profile-pane");
  Object.defineProperty(panel, "offsetWidth", { value: 390 });
  const title = panel;
  pull("touchstart", title, 100, 150, 0);
  pull("touchmove", title, 125, 151, 120);
  pull("touchend", title, 125, 151, 240);
  const springBack = springs.animations.filter((animation) => animation.element === panel).at(-1)!;
  expect(springBack.keyframes[0]!.transform).toBe("translate3d(15px, 0, 0)");
  springBack.currentTime = 90;
  pull("touchstart", title, 100, 150, 250);
  expect(springBack.cancelled).toBe(true);
  const caught = Number(/\((-?[\d.]+)px/.exec(panel.style.transform)![1]);
  expect(caught).toBeGreaterThan(0);
  expect(caught).toBeLessThan(15);
  expect(panel.style.transition).toBe("none");
  act(() => vi.advanceTimersByTime(500));
  expect(panel.style.transform).toBe(`translate3d(${caught}px, 0, 0)`);
  pull("touchcancel", title, 100, 150, 260);
  expect(close).not.toHaveBeenCalled();
  springs.finishAnimations();
  expect(panel.dataset.profilePull).toBe("settled");
  url.query = "profile_pane=1&profile_panel=security";
  view.rerender(<ProfilePane open onOpenChange={close} />);
  expect(panel.dataset.profilePull).toBe("settled"); // Stack changes do not replay outer entry.
  view.unmount();
});

it("hands an interrupted spring-back to the owned Close exit without replaying dismissal", () => {
  vi.useFakeTimers();
  vault.isVaultUnlocked = true;
  const close = vi.fn();
  let finish = () => {};
  function ControlledPane() {
    const [open, setOpen] = useState(true);
    useLayoutEffect(() => { finish = () => setOpen(false); }, []);
    return <ProfilePane open={open} onOpenChange={(next) => { close(next); setOpen(next); }} />;
  }
  const view = render(<ControlledPane />);
  const panel = screen.getByTestId("profile-pane");
  Object.defineProperty(panel, "offsetWidth", { value: 390 });
  pull("touchstart", panel, 100, 150, 0);
  pull("touchmove", panel, 125, 151, 120);
  pull("touchend", panel, 125, 151, 240);
  const frame = screen.getByTestId("profile-pane");
  const computedStyle = window.getComputedStyle.bind(window);
  vi.spyOn(window, "getComputedStyle").mockImplementation((node) => {
    const style = computedStyle(node);
    return new Proxy(style, { get: (target, key) => {
      if (node === panel && key === "transform") return "matrix(1, 0, 0, 1, 12, 0)";
      // Keep the closing frame mounted to inspect its exit ownership.
      if (node === frame && key === "animationName") return node.getAttribute("data-state") === "closed"
        ? "sheet-slide-out-right" : "sheet-slide-in-right";
      return Reflect.get(target, key, target);
    } });
  });
  const springBack = springs.animations.filter((animation) => animation.element === panel).at(-1)!;
  springBack.currentTime = 90;
  fireEvent.click(screen.getByRole("button", { name: "Close Profile" }));
  expect(close).toHaveBeenCalledExactlyOnceWith(false);
  // Close interrupts the spring-back and exits from the drawn position.
  expect(springBack.cancelled).toBe(true);
  expect(panel.dataset.profilePull).toBe("spring");
  const exit = springs.animations.filter((animation) => animation.element === panel).at(-1)!;
  expect(Number(/\((-?[\d.]+)px/.exec(String(exit.keyframes[0]!.transform))![1])).toBeLessThan(15);
  act(() => { finish(); springs.finishAnimations(); vi.advanceTimersByTime(500); });
  expect(close).toHaveBeenCalledOnce();
  view.unmount();
});

it("keeps Profile scroll, fields, horizontal rails and nested dialogs outside the close gesture", () => {
  vault.isVaultUnlocked = true;
  const close = vi.fn();
  const view = render(<ProfilePane open onOpenChange={close} />);
  const panel = screen.getByTestId("profile-pane");
  Object.defineProperty(panel, "offsetWidth", { value: 390 });
  const title = panel;
  const swipe = (target: Element, vertical = false) => {
    pull("touchstart", target, 100, 150, 0);
    pull("touchmove", target, vertical ? 105 : 210, vertical ? 270 : 152, 120);
    pull("touchend", target, 220, vertical ? 290 : 152, 240);
  };
  // The title belongs to the translated panel; vertical scroll stays excluded.
  swipe(title, true);
  swipe(screen.getByRole("button", { name: "Close Profile" }));
  const field = document.createElement("input");
  panel.append(field);
  swipe(field);
  const rail = document.createElement("div");
  rail.style.overflowX = "auto";
  Object.defineProperties(rail, { scrollWidth: { value: 600 }, clientWidth: { value: 200 } });
  panel.append(rail);
  swipe(rail);
  const dialog = document.createElement("div");
  dialog.dataset.slot = "alert-dialog-content";
  dialog.dataset.state = "open";
  document.body.append(dialog);
  swipe(title);
  dialog.remove();
  expect(close).not.toHaveBeenCalled();
  expect(panel.style.transform).toBe("");
  pull("touchstart", title, 100, 150, 0);
  pull("touchmove", title, 125, 151, 120);
  pull("touchend", title, 125, 151, 240);
  expect(panel.style.transform).toBe("translate3d(0px, 0, 0)");
  expect(close).not.toHaveBeenCalled();
  view.unmount();
});

it("defers a URL-requested pane until unlock and removes it immediately on relock", () => {
  const onOpenChange = vi.fn();
  const view = render(<ProfilePane open onOpenChange={onOpenChange} />);
  expect(screen.queryByTestId("profile-pane")).toBeNull();
  vault.isVaultUnlocked = true;
  // The real vault context causes memoized ProfilePane to update when its
  // value changes. This test uses a plain mocked hook, so change a prop to
  // model that context-driven render without removing the production memo.
  view.rerender(
    <ProfilePane open onOpenChange={(nextOpen) => onOpenChange(nextOpen)} />,
  );
  paintFirstFrames();
  expect(screen.getByText("Preferences content")).toBeTruthy();
  vault.isVaultUnlocked = false;
  view.rerender(<ProfilePane open onOpenChange={onOpenChange} />);
  expect(screen.queryByTestId("profile-pane")).toBeNull();
  expect(onOpenChange).not.toHaveBeenCalled();
});

it("anchors the custom close button and keeps the nested back control separate", () => {
  vault.isVaultUnlocked = true;
  const onOpenChange = vi.fn();

  render(<ProfilePane open onOpenChange={onOpenChange} />);

  const close = screen.getByRole("button", { name: "Close Profile" });
  const slot = close.closest<HTMLElement>('[data-native-chrome-slot="profile-close"]')!;
  expect(slot.style.right).toBe(
    "max(1rem, env(safe-area-inset-right, 0px))",
  );
  expect(slot.style.left).toBe("");
  expect(screen.getByRole("button", { name: "Back in Profile" })).toBeTruthy();

  fireEvent.click(close);
  expect(onOpenChange).toHaveBeenCalledWith(false);

  vault.isVaultUnlocked = false;
});

it("names the software updates panel in the visible sheet header", () => {
  url.query = "profile_pane=1&profile_panel=software-updates";
  vault.isVaultUnlocked = true;
  render(<ProfilePane open onOpenChange={vi.fn()} />);
  expect(
    screen.getByRole("heading", { name: "Agent updates" }),
  ).toBeTruthy();
  url.query = "profile_pane=1&profile_panel=preferences";
});

it("focuses the Profile heading rather than pinning Close and returns only to the current owner's opener", async () => {
  vault.isVaultUnlocked = true;
  url.query = "profile_pane=1";
  let replaceOwner = () => {};
  function FocusPane() {
    const [open, setOpen] = useState(false);
    const [owner, setOwner] = useState("owner-a");
    const returnFocus = useRef<{ owner: string; target: HTMLElement } | null>(null);
    useLayoutEffect(() => { replaceOwner = () => setOwner("owner-b"); }, []);
    return <>
      <button onClick={(event) => {
        returnFocus.current = { owner, target: event.currentTarget }; setOpen(true);
      }}>Open authored Profile</button>
      <ProfilePane open={open} owner={owner} onOpenChange={setOpen} returnFocusRef={returnFocus} />
    </>;
  }
  render(<FocusPane />);
  const opener = screen.getByRole("button", { name: "Open authored Profile" });
  fireEvent.click(opener);
  await waitFor(() => expect(screen.getByRole("heading", { name: "Profile" })).toHaveFocus());
  expect(screen.getByRole("button", { name: "Close Profile" })).not.toHaveFocus();
  fireEvent.click(screen.getByRole("button", { name: "Close Profile" }));
  await waitFor(() => expect(opener).toHaveFocus());
  fireEvent.click(opener);
  await waitFor(() => expect(screen.getByRole("heading", { name: "Profile" })).toHaveFocus());
  act(() => replaceOwner());
  fireEvent.click(screen.getByRole("button", { name: "Close Profile" }));
  await waitFor(() =>
    expect(screen.getByTestId("profile-pane")).toHaveAttribute("data-state", "closed"),
  );
  expect(screen.getByTestId("profile-pane")).toHaveAttribute("aria-hidden", "true");
  expect(opener).not.toHaveFocus(); // A stale owner's close cannot steal focus.
});

it("holds the open location while the pane closes, so the exit is one motion", () => {
  // Closing drops the pane query, which also resets the URL location to the
  // root. The sheet keeps its content mounted for the exit slide; if that
  // content followed the URL, the header retitled to "Profile" and the inner
  // stack slid back while the sheet slid out.
  vault.isVaultUnlocked = true;
  url.query = "profile_pane=1&profile_panel=preferences";
  const onOpenChange = vi.fn();
  const view = render(<ProfilePane open onOpenChange={onOpenChange} />);
  paintFirstFrames();
  expect(screen.getByText("Preferences", { exact: true })).toBeTruthy();

  url.query = "";
  view.rerender(
    <ProfilePane open onOpenChange={(nextOpen) => onOpenChange(nextOpen)} />,
  );
  expect(screen.getByText("Preferences", { exact: true })).toBeTruthy();
  expect(screen.queryByText("Profile", { selector: "h2" })).toBeNull();
  expect(screen.getByTestId("pane-body").dataset.panel).toBe("preferences");

  // Reopening follows the URL again.
  url.query = "profile_pane=1";
  view.rerender(<ProfilePane open onOpenChange={onOpenChange} />);
  expect(screen.getByTestId("pane-body").dataset.panel).toBe("root");

  vault.isVaultUnlocked = false;
  url.query = "profile_pane=1&profile_panel=preferences";
});

it("starts the slide with the header and shell, and builds the Profile page after its first frame", () => {
  // Mounting the whole Profile page in the commit that inserts the sheet held
  // the slide's first frame until all of it had rendered and laid out.
  vault.isVaultUnlocked = true;
  url.query = "profile_pane=1";
  render(<ProfilePane open onOpenChange={vi.fn()} />);

  expect(screen.getByTestId("profile-pane")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Close Profile" })).toBeTruthy();
  expect(screen.getByTestId("profile-pane-shell")).toBeTruthy();
  expect(profilePage.renders).toBe(0);

  paintFrame(); // the frame that paints the shell as the slide begins
  expect(profilePage.renders).toBe(0);
  expect(screen.getByTestId("profile-pane-shell")).toBeTruthy();

  paintFrame();
  expect(profilePage.renders).toBeGreaterThan(0);
  expect(screen.getByTestId("pane-body")).toBeTruthy();
  expect(screen.queryByTestId("profile-pane-shell")).toBeNull();

  vault.isVaultUnlocked = false;
  url.query = "profile_pane=1&profile_panel=preferences";
});

it("mounts the Profile page at once under reduced motion, where there is no slide to protect", () => {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query: string) =>
      ({
        matches: query === "(prefers-reduced-motion: reduce)",
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }) as MediaQueryList,
  );
  vault.isVaultUnlocked = true;
  render(<ProfilePane open onOpenChange={vi.fn()} />);

  expect(screen.getByTestId("pane-body")).toBeTruthy();
  expect(screen.queryByTestId("profile-pane-shell")).toBeNull();

  vault.isVaultUnlocked = false;
});


it.each(["connectors", "preferences", "account"])("shows the main Profile page when reopened after closing %s", (panel) => {
  vault.isVaultUnlocked = true;
  url.query = `profile_pane=1&profile_panel=${panel}`;
  const view = render(<ProfilePane open onOpenChange={vi.fn()} />);
  paintFirstFrames();
  expect(screen.getByTestId("pane-body")).toHaveAttribute("data-panel", panel);
  url.query = "";
  view.rerender(<ProfilePane open={false} onOpenChange={vi.fn()} />);
  url.query = "profile_pane=1";
  view.rerender(<ProfilePane open onOpenChange={vi.fn()} />);
  paintFirstFrames();
  expect(screen.getByTestId("pane-body")).toHaveAttribute("data-panel", "root");
  expect(screen.getByRole("heading", { name: "Profile", exact: true })).toBeInTheDocument();
});

it("uses the model review Back layer before leaving its Profile panel", () => {
  vault.isVaultUnlocked = true;
  url.query = "profile_pane=1&profile_panel=world-model";
  window.history.replaceState(null, "", `/?${url.query}`);
  const reviewBack = vi.fn().mockReturnValue(true);
  const unregister = registerBackLayer({ pathname: "/", depth: 3, query: { profile_pane: "1", profile_panel: "world-model" }, back: reviewBack });
  const view = render(<ProfilePane open onOpenChange={vi.fn()} />);
  try {
    fireEvent.click(screen.getByRole("button", { name: "Back in Profile" }));
    expect(reviewBack).toHaveBeenCalledOnce();
    expect(window.location.search).toContain("profile_panel=world-model");
    reviewBack.mockReturnValue(false);
    fireEvent.click(screen.getByRole("button", { name: "Back in Profile" }));
    expect(window.location.search).not.toContain("profile_panel=world-model");
  } finally {
    unregister();
    view.unmount();
  }
});

it("leaves the screen behind Profile unchanged when its panel goes Back", () => {
  vault.isVaultUnlocked = true;
  url.query = "profile_pane=1&profile_panel=world-model";
  window.history.replaceState(null, "", `/?${url.query}`);
  const hostBack = vi.fn().mockReturnValue(true);
  const unregister = registerBackLayer({ pathname: "/", depth: 3, back: hostBack });
  const view = render(<ProfilePane open onOpenChange={vi.fn()} />);
  try {
    fireEvent.click(screen.getByRole("button", { name: "Back in Profile" }));
    expect(hostBack).not.toHaveBeenCalled();
    expect(window.location.search).not.toContain("profile_panel=world-model");
  } finally {
    unregister();
    view.unmount();
  }
});

it("keeps a closed warmed ProfilePane completely out of route transitions and callback churn, yet opens live and tears down on owner change", () => {
  vi.useFakeTimers();
  vault.isVaultUnlocked = true;
  url.pathname = "/one";
  url.query = "";
  const onOpenChange = vi.fn();
  const view = render(<ProfilePane open={false} owner="owner-a" onOpenChange={onOpenChange} />);

  // Allow idle prewarm to mount the retained closed ProfilePage once.
  act(() => {
    vi.advanceTimersByTime(200);
  });
  expect(profilePage.renders).toBe(1);
  expect(url.pathnameReads).toBe(0);
  expect(url.searchReads).toBe(0);

  // Move across primary tabs and Finance while passing a fresh onOpenChange
  // closure on each move (matching providers.tsx's pathname-scoped callback).
  profilePage.renders = 0;
  for (const nextPath of ["/", "/one", "/connect", "/one/feed", "/one/finance", "/"]) {
    url.pathname = nextPath;
    view.rerender(
      <ProfilePane
        open={false}
        owner="owner-a"
        onOpenChange={(nextOpen) => onOpenChange(nextOpen)}
      />,
    );
  }
  expect(profilePage.renders).toBe(0);
  expect(url.pathnameReads).toBe(0);
  expect(url.searchReads).toBe(0);

  // Opening immediately subscribes to the live route and shows the requested panel.
  url.pathname = "/one/feed";
  url.query = "profile_pane=1&profile_panel=security";
  view.rerender(<ProfilePane open owner="owner-a" onOpenChange={onOpenChange} />);
  expect(url.pathnameReads).toBeGreaterThan(0);
  expect(url.searchReads).toBeGreaterThan(0);
  expect(screen.getByRole("heading", { name: "Security & privacy" })).toBeTruthy();
  expect(screen.getByTestId("pane-body")).toHaveAttribute("data-panel", "security");

  // Owner change resets the retained surface cleanly.
  view.rerender(<ProfilePane open={false} owner="owner-b" onOpenChange={onOpenChange} />);
  expect(screen.queryByTestId("pane-body")).toBeNull();
  view.unmount();
});

it("keeps a closed NativeProfilePane from redrawing ProfilePage across tab popstate moves", async () => {
  native.enabled = true;
  native.scoreSupported = true;
  vault.isVaultUnlocked = true;
  window.history.replaceState(null, "", "/one");
  const onOpenChange = vi.fn();
  const view = render(<ProfilePane open={false} owner="owner-a" onOpenChange={onOpenChange} />);
  expect(await screen.findByTestId("pane-body")).toHaveAttribute("data-native-open", "false");
  profilePage.renders = 0;

  for (const nextPath of ["/", "/one/feed", "/one/finance", "/one"]) {
    await act(async () => {
      window.history.replaceState(null, "", nextPath);
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    view.rerender(
      <ProfilePane
        open={false}
        owner="owner-a"
        onOpenChange={(nextOpen) => onOpenChange(nextOpen)}
      />,
    );
  }
  expect(profilePage.renders).toBe(0);
  view.unmount();
});
