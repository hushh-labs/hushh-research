import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetchPuppyStatus: vi.fn(),
  refreshPuppyLink: vi.fn(),
  fetchPuppyChatStream: vi.fn(),
  // What the shared link store would hand every surface on the page.
  link: { current: null as unknown },
  navigation: { pathname: "/", search: "" },
}));

vi.mock("next/navigation", () => ({
  usePathname: () => mocks.navigation.pathname,
  useSearchParams: () => new URLSearchParams(mocks.navigation.search),
}));

vi.mock("@/lib/services/puppy-one-service", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@/lib/services/puppy-one-service")>();
  return {
    ...original,
    fetchPuppyStatus: mocks.fetchPuppyStatus,
    refreshPuppyLink: mocks.refreshPuppyLink,
    fetchPuppyChatStream: mocks.fetchPuppyChatStream,
  };
});

vi.mock("@/lib/hermes/use-puppy-link", () => ({
  usePuppyLink: () => mocks.link.current,
}));

vi.mock("@/components/agent/puppy-model-picker", () => ({
  PuppyModelPicker: ({ currentModel }: { currentModel?: string }) => (
    <button title="Choose machine model">{currentModel}</button>
  ),
}));

import { HermesChatPanel } from "@/components/agent/hermes-chat-panel";
import {
  clearPuppySetupTiming,
  markPuppyFirstLocalText,
  markPuppySetupStarted,
} from "@/lib/agent/puppy-setup-timing";
import type { PuppyLink, PuppyStatus } from "@/lib/services/puppy-one-service";

/**
 * What a person sees when the bridge on the SERVER is not connected.
 *
 * On uat.one.hushh.ai and one.hushh.ai that is every person, always: the
 * loopback the bridge reaches is a container, not anyone's Mac. So the empty
 * state has to be driven by what One knows about the owner's machine, and
 * the developer's hint about a server env key has to stay on localhost.
 */

const NOT_CONFIGURED: PuppyStatus = {
  connected: false,
  reason: "not_configured",
  message:
    "Set HERMES_API_SERVER_KEY to talk to the Hermes agent on this machine.",
};

const GITHUB = "https://github.com/hushh-labs/hussh-one-hermes";
const DEVICES =
  "/?profile_pane=1&profile_panel=security&profile_detail=trusted-devices";

function link(overrides: Partial<PuppyLink>): PuppyLink {
  return {
    state: "unavailable",
    device: null,
    activeCount: 0,
    checkedAt: Date.now(),
    ...overrides,
  };
}

function device(overrides: Partial<NonNullable<PuppyLink["device"]>> = {}) {
  return {
    id: "dev-1",
    name: "Kushal's Mac",
    lastHeartbeatAt: Date.now() - 3 * 60_000,
    lastSyncedAt: null,
    heartbeat: null,
    ...overrides,
  };
}

const realLocation = window.location;

function setHostname(hostname: string) {
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...realLocation, hostname, origin: `https://${hostname}` },
  });
}

async function mount(
  // Null is the pre-read sentinel the shared store hands every surface before
  // its first read lands. Every case here used to pass a real link, which is
  // exactly why the first-load window shipped reading as a failed check.
  value: PuppyLink | null,
  status: PuppyStatus = NOT_CONFIGURED,
) {
  mocks.fetchPuppyStatus.mockResolvedValue(status);
  mocks.link.current = value;
  const view = render(<HermesChatPanel />);
  await waitFor(() => expect(mocks.fetchPuppyStatus).toHaveBeenCalled());
  return view;
}

beforeEach(() => {
  setHostname("uat.one.hushh.ai");
  clearPuppySetupTiming();
  mocks.refreshPuppyLink.mockResolvedValue(link({ state: "unlinked" }));
});

afterEach(() => {
  vi.clearAllMocks();
  mocks.navigation.pathname = "/";
  mocks.navigation.search = "";
  Object.defineProperty(window, "location", {
    configurable: true,
    value: realLocation,
  });
});

describe("HermesChatPanel when the bridge is not connected", () => {
  it("opens the Profile pane on the current route while preserving route query state", async () => {
    mocks.navigation.pathname = "/one/puppy";
    mocks.navigation.search = "tab=chat";
    await mount(link({ state: "unlinked" }));

    expect(screen.getByRole("link", { name: "Trusted devices" })).toHaveAttribute(
      "href",
      "/one/puppy?tab=chat&profile_pane=1&profile_panel=security&profile_detail=trusted-devices",
    );
  });

  it("opens Trusted devices as a step away from this chat, so the pane's Back returns here", async () => {
    // Founder report: Back from Trusted devices landed on Security (the
    // detail's static parent) instead of the Puppy chat it was opened from.
    // Followed as a plain link the pane entry carried no origin at all.
    mocks.navigation.pathname = "/";
    mocks.navigation.search = "";
    await mount(link({ state: "unlinked" }));
    const pushState = vi.spyOn(window.history, "pushState");

    fireEvent.click(screen.getByRole("link", { name: "Trusted devices" }));

    expect(pushState).toHaveBeenCalledOnce();
    const [state, , url] = pushState.mock.calls[0];
    expect(url).toBe(DEVICES);
    expect((state as Record<string, unknown>).__hushhProfilePane).toEqual({
      depth: 1,
      returnsToOrigin: true,
    });
    pushState.mockRestore();
    window.history.replaceState(null, "", "/");
  });

  it("live: names the machine, the model and when it was seen, and opens the Profile pane", async () => {
    await mount(
      link({
        state: "live",
        activeCount: 1,
        device: device({
          heartbeat: { current_model: "gemma-4-26b-a4b-qat", busy: false },
        }),
      }),
    );

    expect(
      await screen.findByText(
        /Puppy One is connected to your account on Kushal's Mac · gemma-4-26b-a4b-qat · seen 3 minutes ago\. Chat here works from that machine\./,
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Trusted devices" })).toHaveAttribute(
      "href",
      DEVICES,
    );
    // The pill carries the device, in the colour that means live.
    expect(screen.getByText("connected · Kushal's Mac")).toBeInTheDocument();
    // The composer stays gated on the bridge, and says WHY in words that
    // agree with the green pill above it. "Puppy One is not connected" under
    // "connected · Kushal's Mac" was the contradiction this test used to pin.
    expect(
      screen.getByPlaceholderText("Chat with Puppy One from Kushal's Mac"),
    ).toBeDisabled();
    expect(screen.queryByPlaceholderText("Puppy One is not connected")).not.toBeInTheDocument();
    expect(screen.queryByText(/HERMES_API_SERVER_KEY/)).not.toBeInTheDocument();
  });

  it("live: omits the model clause when the snapshot did not name one", async () => {
    await mount(link({ state: "live", activeCount: 1, device: device() }));
    expect(
      await screen.findByText(
        /Puppy One is connected to your account on Kushal's Mac · seen 3 minutes ago\./,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/running/)).not.toBeInTheDocument();
  });

  it("quiet: says when the machine was last seen and how to check it", async () => {
    await mount(
      link({
        state: "quiet",
        activeCount: 1,
        device: device({ lastHeartbeatAt: Date.now() - 2 * 60 * 60_000 }),
      }),
    );
    const copy = await screen.findByText(/Puppy One on Kushal's Mac was last seen 2 hours ago/);
    // The human action leads. The state being explained is precisely the one
    // in which that machine is not available to type a slash command into, so
    // waking it is said first and the command is the fallback. No promise that
    // waking it works: quiet also covers a stopped gateway and a dead network.
    expect(copy).toHaveTextContent(
      "Puppy One on Kushal's Mac was last seen 2 hours ago. It answers only while that Mac is on and awake, so waking it is the first thing to try. If it stays quiet after that, run /hussh-one status on that machine.",
    );
    expect(copy).not.toHaveTextContent(/comes back/);
    expect(screen.getByText("last seen 2 hours ago")).toBeInTheDocument();
    // The only navigation this state can honestly offer, pinned the way the
    // live and unlinked states already pin theirs.
    expect(screen.getByRole("link", { name: "Trusted devices" })).toHaveAttribute(
      "href",
      DEVICES,
    );
    // The placeholder hedges to the same strength as the copy above it.
    expect(
      screen.getByPlaceholderText("Puppy One on Kushal's Mac is quiet right now"),
    ).toBeDisabled();

    mocks.refreshPuppyLink.mockResolvedValueOnce(link({ state: "quiet", device: device({}) }));
    fireEvent.click(screen.getByRole("button", { name: "Check connection" }));
    expect(
      await screen.findByText("Found Kushal's Mac, waiting for it to check in."),
    ).toBeInTheDocument();
  });

  it("quiet: says the machine has not reported when it never has", async () => {
    await mount(
      link({
        state: "quiet",
        activeCount: 1,
        device: device({ lastHeartbeatAt: null }),
      }),
    );
    // Never reported is not "offline": the device is trusted and either older
    // than the heartbeat or between connecting and its first push.
    const copy = await screen.findByText(
      /Puppy One on Kushal's Mac is trusted but has not reported yet/,
    );
    expect(copy).not.toHaveTextContent(/asleep or offline/);
    // No wake instruction here: this device is not asleep, and saying so would
    // be a guess dressed as a fact.
    expect(copy).not.toHaveTextContent(/on and awake/);
    expect(screen.getByText("not connected")).toBeInTheDocument();
    expect(
      screen.getByPlaceholderText("Puppy One on Kushal's Mac has not reported yet"),
    ).toBeDisabled();
    expect(screen.getByRole("link", { name: "Trusted devices" })).toHaveAttribute(
      "href",
      DEVICES,
    );
  });

  it("unlinked: points at the install source and the Profile pane", async () => {
    await mount(link({ state: "unlinked" }));
    expect(
      await screen.findByText(/Puppy One isn't connected to your account yet/),
    ).toHaveTextContent(
      "Puppy One isn't connected to your account yet. Install it on your Mac, then run /hussh-one connect.",
    );
    const github = screen.getByRole("link", { name: "Get Puppy One on GitHub" });
    expect(github).toHaveAttribute("href", GITHUB);
    expect(github).toHaveAttribute("target", "_blank");
    expect(github).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.getByRole("link", { name: "Trusted devices" })).toHaveAttribute(
      "href",
      DEVICES,
    );
    expect(screen.getByText("not connected")).toBeInTheDocument();
  });

  it("revoked: says so and names the way back", async () => {
    await mount(link({ state: "revoked" }));
    expect(
      await screen.findByText(/Puppy One was unlinked from this account/),
    ).toHaveTextContent(
      // `connect`, not `reconnect`: the agent's own remedy for a revoked
      // (sealed) device, and `reconnect` refuses to run on one.
      "Puppy One was unlinked from this account. On that machine, run /hussh-one connect.",
    );
    // Unlinking can be done from another session or by someone else on the
    // account, so this is news, and the Profile detail is the only surface that
    // says which device and when. Still no install anchor: that machine already
    // has Puppy One on it.
    expect(screen.getByRole("link", { name: "Trusted devices" })).toHaveAttribute(
      "href",
      DEVICES,
    );
    expect(
      screen.queryByRole("link", { name: "Get Puppy One on GitHub" }),
    ).not.toBeInTheDocument();
  });

  it("checking: says nothing about the machine before the first read lands", async () => {
    // The link store answers null until its first read lands, and that read
    // goes through a Firebase token plus a backend roundtrip while the bridge
    // status returns instantly on a deployed origin. Null (never asked) and
    // "unavailable" (asked, failed) used to render identically.
    await mount(null);
    expect(await screen.findByText("Checking Puppy One…")).toBeInTheDocument();
    expect(screen.getByText("checking…")).toBeInTheDocument();
    expect(screen.getByPlaceholderText("Checking Puppy One…")).toBeDisabled();
    // The two strings that belong to a FAILED read, and only to a failed read.
    expect(
      screen.queryByText("Couldn't check your Puppy One link right now."),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("not connected")).not.toBeInTheDocument();
  });

  it("checking: holds that form even once the bridge has answered", async () => {
    // Frame two: `status` lands well before the link, so a gate on `status`
    // alone would leave the failure sentence painted for the whole link
    // window. This is the case that gate would miss.
    await mount(null, NOT_CONFIGURED);
    await waitFor(() => expect(mocks.fetchPuppyStatus).toHaveBeenCalled());
    expect(await screen.findByText("Checking Puppy One…")).toBeInTheDocument();
    expect(
      screen.queryByText("Couldn't check your Puppy One link right now."),
    ).not.toBeInTheDocument();
  });

  it("unavailable: admits the link could not be checked", async () => {
    await mount(link({ state: "unavailable" }));
    expect(
      await screen.findByText("Couldn't check your Puppy One link right now."),
    ).toBeInTheDocument();
    expect(screen.getByText("not connected")).toBeInTheDocument();
  });

  it("keeps the HERMES_API_SERVER_KEY hint off a deployed origin", async () => {
    setHostname("uat.one.hushh.ai");
    await mount(link({ state: "unlinked" }));
    await screen.findByText(/isn't connected to your account yet/);
    expect(screen.queryByText(/HERMES_API_SERVER_KEY/)).not.toBeInTheDocument();
  });

  it("shows the HERMES_API_SERVER_KEY hint on localhost, under the real state", async () => {
    setHostname("localhost");
    await mount(link({ state: "unlinked" }));
    const state = await screen.findByText(/isn't connected to your account yet/);
    const hint = screen.getByText(
      "Set HERMES_API_SERVER_KEY to talk to the Hermes agent on this machine.",
    );
    expect(hint).toBeInTheDocument();
    // Second line, not the headline.
    expect(
      state.compareDocumentPosition(hint) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("shows the connected bridge's model once in its picker", async () => {
    await mount(
      link({ state: "unlinked" }),
      { connected: true, model: "gemma-4-26b-a4b-qat" },
    );
    expect(await screen.findByRole("button", { name: "gemma-4-26b-a4b-qat" })).toBeInTheDocument();
    expect(screen.getAllByText("gemma-4-26b-a4b-qat")).toHaveLength(1);
    expect(screen.queryByText(/isn't connected to your account/)).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText("Ask Puppy One…")).not.toBeDisabled();
  });

  it("shows guided 3-step pairing controls, checks connection, and times setup to first answer", async () => {
    const markSpy = vi.spyOn(window.performance, "mark");
    const measureSpy = vi.spyOn(window.performance, "measure");
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const view = await mount(link({ state: "unlinked" }));
    expect(await screen.findByTestId("puppy-pairing-card")).toBeInTheDocument();
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
    expect(
      screen.getByText(
        "When pinned to this Mac, answers run locally and never fall back to cloud models.",
      ),
    ).toBeInTheDocument();
    expect(markSpy).toHaveBeenCalledWith("puppy.setup.started");

    fireEvent.click(screen.getByRole("button", { name: "Copy /hussh-one connect" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("/hussh-one connect"));
    expect(
      await screen.findByRole("button", { name: "Copied /hussh-one connect" }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Check connection" }));
    await waitFor(() => expect(mocks.refreshPuppyLink).toHaveBeenCalledTimes(1));
    expect(
      await screen.findByText(
        "No linked Mac found yet. Enter /hussh-one connect in Hermes on your Mac first.",
      ),
    ).toBeInTheDocument();

    mocks.fetchPuppyStatus.mockResolvedValue({ connected: true, model: "gemma-4-26b-a4b-qat" });
    mocks.fetchPuppyChatStream.mockResolvedValue(
      new Response(
        'event: start\ndata: {"sessionId":"s-1"}\n\n' +
          'data: {"author":"one","partial":true,"content":{"parts":[{"text":"Local reply"}]}}\n\n' +
          "event: done\ndata: {}\n\n",
        { headers: { "Content-Type": "text/event-stream" } },
      ),
    );
    view.rerender(<HermesChatPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Check connection" }));
    const editor = await screen.findByPlaceholderText("Ask Puppy One…");
    fireEvent.change(editor, { target: { value: "Hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Send to Puppy One" }));

    await waitFor(() => {
      expect(markSpy).toHaveBeenCalledWith("puppy.setup.first-text");
      expect(measureSpy).toHaveBeenCalledWith(
        "puppy.setup.to-first-text",
        expect.objectContaining({
          start: expect.any(Number),
          end: expect.any(Number),
        }),
      );
    });
    markSpy.mockRestore();
    measureSpy.mockRestore();
  });

  it("ignores unpinned answers for local timing and keeps Check connection when bridge is down", async () => {
    const markSpy = vi.spyOn(window.performance, "mark");
    const first = await mount(link({ state: "live", activeCount: 1, device: device() }), { connected: false });
    expect(await screen.findByRole("button", { name: "Check connection" })).toBeInTheDocument();
    first.unmount();

    clearPuppySetupTiming();
    markSpy.mockClear();
    window.localStorage.setItem("hussh.puppy.on_device", "0");
    const view = await mount(link({ state: "unlinked" }));
    expect(await screen.findByTestId("puppy-pairing-card")).toBeInTheDocument();

    mocks.fetchPuppyStatus.mockResolvedValue({ connected: true, model: "gemma-4-26b-a4b-qat" });
    mocks.fetchPuppyChatStream.mockResolvedValue(
      new Response(
        'event: start\ndata: {"sessionId":"s-2"}\n\n' +
          'data: {"author":"one","partial":true,"content":{"parts":[{"text":"Off-device reply"}]}}\n\n' +
          "event: done\ndata: {}\n\n",
        { headers: { "Content-Type": "text/event-stream" } },
      ),
    );
    view.rerender(<HermesChatPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Check connection" }));
    const editor = await screen.findByPlaceholderText("Ask Puppy One…");
    fireEvent.change(editor, { target: { value: "Hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Send to Puppy One" }));

    expect(await screen.findByText("Off-device reply")).toBeInTheDocument();
    expect(markSpy).not.toHaveBeenCalledWith("puppy.setup.first-text");
    window.localStorage.removeItem("hussh.puppy.on_device");
    markSpy.mockRestore();
  });

  it("ignores in-flight connection refresh results after an owner-keyed remount", async () => {
    let resolveRefresh!: (next: PuppyLink) => void;
    mocks.refreshPuppyLink.mockImplementationOnce(
      () =>
        new Promise<PuppyLink>((resolve) => {
          resolveRefresh = resolve;
        }),
    );
    mocks.fetchPuppyStatus.mockResolvedValue({ connected: false, reason: "unreachable", message: "down" });
    mocks.link.current = link({ state: "unlinked" });

    const view = render(<HermesChatPanel key="acct-1" />);
    await waitFor(() => expect(mocks.fetchPuppyStatus).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Check connection" }));
    await waitFor(() => expect(resolveRefresh).toBeTypeOf("function"));
    expect(mocks.fetchPuppyStatus).toHaveBeenCalledTimes(2);

    mocks.link.current = link({ state: "unlinked" });
    view.rerender(<HermesChatPanel key="acct-2" />);
    expect(screen.getByRole("button", { name: "Check connection" })).toBeEnabled();

    resolveRefresh(link({ state: "revoked" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(
      screen.queryByText(
        "This Mac is still unlinked. Enter /hussh-one connect in Hermes on your Mac first.",
      ),
    ).not.toBeInTheDocument();
  });

  it("unlocks local chat as soon as the bridge answers without waiting on a slow remote link check", async () => {
    let resolveRemote!: (next: PuppyLink) => void;
    mocks.refreshPuppyLink.mockImplementationOnce(
      () =>
        new Promise<PuppyLink>((resolve) => {
          resolveRemote = resolve;
        }),
    );
    mocks.fetchPuppyStatus
      .mockResolvedValueOnce({ connected: false, reason: "unreachable", message: "down" })
      .mockResolvedValueOnce({ connected: true, model: "gemma-4-26b-a4b-qat" });
    mocks.link.current = link({ state: "unlinked" });

    render(<HermesChatPanel />);
    await waitFor(() => expect(mocks.fetchPuppyStatus).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Check connection" }));

    // Local readiness lands while refreshPuppyLink() is still pending.
    const editor = await screen.findByPlaceholderText("Ask Puppy One…");
    expect(editor).toBeEnabled();
    expect(resolveRemote).toBeTypeOf("function");

    // Releasing the stale remote failure afterwards must not show stale guidance.
    resolveRemote(link({ state: "unavailable" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(
      screen.queryByText("Could not reach Agent One yet. Try again in a moment."),
    ).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText("Ask Puppy One…")).toBeEnabled();
  });

  it("ignores stale link guidance when a newer status read supersedes an older refresh", async () => {
    let resolveFirstLink!: (next: PuppyLink) => void;
    mocks.refreshPuppyLink.mockImplementationOnce(
      () =>
        new Promise<PuppyLink>((resolve) => {
          resolveFirstLink = resolve;
        }),
    );
    mocks.fetchPuppyStatus
      .mockResolvedValueOnce({ connected: false, reason: "unreachable", message: "down" })
      .mockResolvedValueOnce({ connected: false, reason: "unreachable", message: "down" })
      .mockResolvedValueOnce({ connected: true, model: "gemma-4-26b-a4b-qat" });
    mocks.link.current = link({ state: "unlinked" });

    const view = render(<HermesChatPanel />);
    await waitFor(() => expect(mocks.fetchPuppyStatus).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Check connection" }));
    await waitFor(() => expect(resolveFirstLink).toBeTypeOf("function"));

    // Simulate a newer poll succeeding while the first check's link read is still pending.
    view.rerender(<HermesChatPanel active={false} />);
    view.rerender(<HermesChatPanel active={true} />);
    expect(await screen.findByPlaceholderText("Ask Puppy One…")).toBeEnabled();

    // Resolving the older link read with a failure must not write stale guidance.
    resolveFirstLink(link({ state: "revoked" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(
      screen.queryByText(
        "This Mac is still unlinked. Enter /hussh-one connect in Hermes on your Mac first.",
      ),
    ).not.toBeInTheDocument();
  });

  it("isolates setup timing from hidden siblings, measures first local text once, and clears on abort", async () => {
    const markSpy = vi.spyOn(window.performance, "mark");
    const measureSpy = vi.spyOn(window.performance, "measure");
    mocks.fetchPuppyStatus.mockResolvedValue(NOT_CONFIGURED);
    mocks.link.current = link({ state: "unlinked" });

    // Mount active panel A alongside a hidden sibling B, then unmount B.
    const view = render(
      <>
        <HermesChatPanel key="conv-a" active={true} />
        <HermesChatPanel key="conv-b" active={false} />
      </>,
    );
    await waitFor(() =>
      expect(
        markSpy.mock.calls.filter(([name]) => name === "puppy.setup.started"),
      ).toHaveLength(1),
    );

    // Unmounting hidden sibling B must not clear active panel A's setup timer.
    view.rerender(<HermesChatPanel key="conv-a" active={true} />);

    mocks.fetchPuppyStatus.mockResolvedValue({ connected: true, model: "gemma-4-26b-a4b-qat" });
    mocks.fetchPuppyChatStream.mockResolvedValueOnce(
      new Response(
        'event: start\ndata: {"sessionId":"s-once"}\n\n' +
          'data: {"author":"one","partial":true,"content":{"parts":[{"text":"First chunk "}]}}\n\n' +
          'data: {"author":"one","partial":true,"content":{"parts":[{"text":"second chunk"}]}}\n\n' +
          "event: done\ndata: {}\n\n",
        { headers: { "Content-Type": "text/event-stream" } },
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Check connection" }));
    const editor = await screen.findByPlaceholderText("Ask Puppy One…");
    fireEvent.change(editor, { target: { value: "Ping" } });
    fireEvent.click(screen.getByRole("button", { name: "Send to Puppy One" }));

    await waitFor(() => {
      expect(
        markSpy.mock.calls.filter(([name]) => name === "puppy.setup.first-text"),
      ).toHaveLength(1);
      expect(
        measureSpy.mock.calls.filter(([name]) => name === "puppy.setup.to-first-text"),
      ).toHaveLength(1);
    });
    view.unmount();

    // Aborting a setup turn before any text arrives clears timing so later answers are not timed.
    clearPuppySetupTiming();
    markSpy.mockClear();
    measureSpy.mockClear();
    mocks.fetchPuppyStatus
      .mockResolvedValueOnce(NOT_CONFIGURED)
      .mockResolvedValueOnce({ connected: true, model: "gemma-4-26b-a4b-qat" });
    mocks.fetchPuppyChatStream
      .mockImplementationOnce(
        ({ signal }: { signal?: AbortSignal }) =>
          new Promise<Response>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
          }),
      )
      .mockResolvedValueOnce(
        new Response(
          'event: start\ndata: {"sessionId":"s-after-abort"}\n\n' +
            'data: {"author":"one","partial":true,"content":{"parts":[{"text":"Later reply"}]}}\n\n' +
            "event: done\ndata: {}\n\n",
          { headers: { "Content-Type": "text/event-stream" } },
        ),
      );
    render(<HermesChatPanel key="conv-abort" active={true} />);
    await screen.findByTestId("puppy-pairing-card");
    fireEvent.click(screen.getByRole("button", { name: "Check connection" }));
    const abortEditor = await screen.findByPlaceholderText("Ask Puppy One…");
    fireEvent.change(abortEditor, { target: { value: "Cancel me" } });
    fireEvent.click(screen.getByRole("button", { name: "Send to Puppy One" }));
    fireEvent.click(await screen.findByRole("button", { name: "Stop" }));

    await waitFor(() => expect(abortEditor).toBeEnabled());
    fireEvent.change(abortEditor, { target: { value: "Try again" } });
    fireEvent.click(screen.getByRole("button", { name: "Send to Puppy One" }));
    expect(await screen.findByText("Later reply")).toBeInTheDocument();
    expect(markSpy).not.toHaveBeenCalledWith("puppy.setup.first-text");
    expect(measureSpy).not.toHaveBeenCalled();

    markSpy.mockRestore();
    measureSpy.mockRestore();
  });

  it("re-enables Check connection when a superseding disconnected poll lands mid-refresh", async () => {
    let resolveSlowLink!: (next: PuppyLink) => void;
    mocks.refreshPuppyLink.mockImplementationOnce(
      () =>
        new Promise<PuppyLink>((resolve) => {
          resolveSlowLink = resolve;
        }),
    );
    mocks.fetchPuppyStatus.mockResolvedValue({
      connected: false,
      reason: "unreachable",
      message: "down",
    });
    mocks.link.current = link({ state: "unlinked" });

    const view = render(<HermesChatPanel active={true} />);
    await waitFor(() => expect(mocks.fetchPuppyStatus).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Check connection" }));
    await waitFor(() => expect(resolveSlowLink).toBeTypeOf("function"));

    // A superseding poll (while still disconnected) bumps statusSeqRef.
    view.rerender(<HermesChatPanel active={false} />);
    view.rerender(<HermesChatPanel active={true} />);
    await waitFor(() => expect(mocks.fetchPuppyStatus).toHaveBeenCalledTimes(3));

    // The retry button must be re-enabled even before the stale link finishes.
    expect(screen.getByRole("button", { name: "Check connection" })).toBeEnabled();

    // Resolving the stale link afterwards must neither re-disable nor show stale guidance.
    resolveSlowLink(link({ state: "revoked" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByRole("button", { name: "Check connection" })).toBeEnabled();
    expect(
      screen.queryByText(
        "This Mac is still unlinked. Enter /hussh-one connect in Hermes on your Mac first.",
      ),
    ).not.toBeInTheDocument();
  });

  it("does not start setup timing on a warm already-connected bridge and measures overlapping scopes accurately", async () => {
    const nowSpy = vi.spyOn(window.performance, "now");
    const markSpy = vi.spyOn(window.performance, "mark");
    const measureSpy = vi.spyOn(window.performance, "measure");

    // 1. Warm already-connected bridge must not emit setup timing on initial render.
    let resolveWarmStatus!: (next: PuppyStatus) => void;
    mocks.fetchPuppyStatus.mockImplementationOnce(
      () =>
        new Promise<PuppyStatus>((resolve) => {
          resolveWarmStatus = resolve;
        }),
    );
    mocks.link.current = link({ state: "unlinked" });
    const warmView = render(<HermesChatPanel />);
    expect(markSpy).not.toHaveBeenCalledWith("puppy.setup.started");
    resolveWarmStatus({ connected: true, model: "gemma-4-26b-a4b-qat" });
    await screen.findByPlaceholderText("Ask Puppy One…");
    expect(markSpy).not.toHaveBeenCalledWith("puppy.setup.started");
    warmView.unmount();

    // 2. Two overlapping scopes record exact independent start/end timestamps.
    clearPuppySetupTiming();
    measureSpy.mockClear();
    nowSpy
      .mockReturnValueOnce(1000) // scope-a start
      .mockReturnValueOnce(5000) // scope-b start
      .mockReturnValueOnce(6500) // scope-b finish (duration 1500ms)
      .mockReturnValueOnce(9000); // scope-a finish (duration 8000ms)

    markPuppySetupStarted("scope-a");
    markPuppySetupStarted("scope-b");
    markPuppyFirstLocalText("scope-b");
    markPuppyFirstLocalText("scope-a");

    expect(measureSpy).toHaveBeenNthCalledWith(1, "puppy.setup.to-first-text", {
      start: 5000,
      end: 6500,
    });
    expect(measureSpy).toHaveBeenNthCalledWith(2, "puppy.setup.to-first-text", {
      start: 1000,
      end: 9000,
    });

    nowSpy.mockRestore();
    markSpy.mockRestore();
    measureSpy.mockRestore();
  });
});
