import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { FeedForYouView, madeBeforeToday, type FeedForYouViewProps } from "@/components/feed/feed-for-you-view";
import { FeedSections } from "@/components/feed/feed-sections";
import { FeedTopBarContent } from "@/components/feed/feed-top-bar-slot";
import { TopBarRouteExtensionHost } from "@/components/app-ui/top-bar-route-extension";
import { FEED_IDEAS_PROMPT, FEED_START_PROMPT, INBOX_CATCH_UP_PROMPT, WEEK_PLAN_PROMPT, type ForYouCard } from "@/lib/feed/for-you";

const now = new Date(2026, 11, 27, 10, 0).getTime();
const meeting: ForYouCard = {
  id: "calendar:e1", kind: "today", source: "From Calendar", title: "Design review", when: "10:05 – 10:30 · Google Meet",
  startsAt: now + 5 * 60_000, endsAt: now + 30 * 60_000, conferenceUrl: "https://meet.google.com/abc-defg-hij",
};

function renderView(patch: Partial<FeedForYouViewProps> = {}) {
  const props: FeedForYouViewProps = {
    memory: "has-memory", loading: false, cards: [], calendar: "connected", now,
    onAsk: vi.fn(), onHide: vi.fn(), onOpenCalendar: vi.fn(), onConnectCalendar: vi.fn(), ...patch,
  };
  render(<FeedForYouView {...props} />);
  return props;
}

describe("FeedForYouView", () => {
  it("starts an owner with empty memory on a conversation with One", () => {
    const props = renderView({ memory: "empty" });
    const hero = screen.getByTestId("feed-for-you-empty-memory");
    expect(within(hero).getByRole("heading", { name: "Your feed starts with a conversation" })).toBeInTheDocument();
    fireEvent.click(within(hero).getByRole("button", { name: "Talk to One" }));
    expect(props.onAsk).toHaveBeenCalledWith(FEED_START_PROMPT);
    expect(screen.getByRole("textbox", { name: "Or tell One what you want to see" })).toBeInTheDocument();
    expect(screen.queryByTestId("feed-for-you-caught-up")).toBeNull();
  });

  it("sends picked starter topics to One in one message", () => {
    const props = renderView({ memory: "empty" });
    expect(screen.queryByRole("button", { name: /topics? to One$/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "AI" }));
    fireEvent.click(screen.getByRole("button", { name: "Travel" }));
    expect(screen.getByRole("button", { name: "AI" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Send 2 topics to One" }));
    expect(props.onAsk).toHaveBeenCalledWith(expect.stringContaining("I'm interested in AI, Travel."));
    expect(screen.getByRole("button", { name: "AI" })).toHaveAttribute("aria-pressed", "false");
  });

  it("sends what the feed should focus on with Enter or the send button, and ignores blank text", () => {
    const props = renderView();
    const input = screen.getByRole("textbox", { name: "What should your feed focus on?" });
    const send = screen.getByRole("button", { name: "Send to One" });
    expect(send).toBeDisabled();
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(props.onAsk).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "More startup news" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(props.onAsk).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(props.onAsk).toHaveBeenCalledWith(expect.stringContaining("For my Feed: More startup news"));
    expect(input).toHaveValue("");
    fireEvent.change(input, { target: { value: "Less crypto" } });
    fireEvent.click(send);
    expect(props.onAsk).toHaveBeenLastCalledWith(expect.stringContaining("For my Feed: Less crypto"));
  });

  it("shows today's meetings with Prepare, Join while the call is near, and Hide", () => {
    const later = { ...meeting, id: "calendar:e2", title: "1:1", startsAt: now + 3 * 3_600_000, endsAt: now + 4 * 3_600_000 };
    const props = renderView({ cards: [meeting, later] });
    const [first, second] = screen.getAllByTestId("feed-for-you-card");
    expect(within(first!).getByRole("heading", { name: "Design review" })).toBeInTheDocument();
    expect(within(first!).getByRole("link", { name: "Join call" })).toHaveAttribute("href", meeting.conferenceUrl);
    expect(within(second!).queryByRole("link", { name: "Join call" })).toBeNull();
    fireEvent.click(within(second!).getByRole("button", { name: "Open Calendar" }));
    expect(props.onOpenCalendar).toHaveBeenCalled();
    fireEvent.click(within(first!).getByRole("button", { name: "Prepare with One" }));
    expect(props.onAsk).toHaveBeenCalledWith(expect.stringContaining('"Design review"'));
    fireEvent.click(within(first!).getByRole("button", { name: "Hide Design review for today" }));
    expect(props.onHide).toHaveBeenCalledWith("calendar:e1");
    expect(screen.queryByTestId("feed-for-you-caught-up")).toBeNull();
  });

  it("says the owner is caught up when nothing is new, and offers ideas from One", () => {
    const props = renderView();
    fireEvent.click(within(screen.getByTestId("feed-for-you-caught-up")).getByRole("button", { name: "Ask One for ideas" }));
    expect(props.onAsk).toHaveBeenCalledWith(FEED_IDEAS_PROMPT);
    expect(screen.queryByTestId("feed-for-you-connect-calendar")).toBeNull();
  });

  it("shows a loading state instead of claiming nothing is new", () => {
    renderView({ loading: true, memory: "unknown", calendar: "unknown" });
    expect(screen.getByRole("status", { name: "Loading suggestions" })).toBeInTheDocument();
    expect(screen.queryByTestId("feed-for-you-caught-up")).toBeNull();
    expect(screen.queryByTestId("feed-for-you-empty-memory")).toBeNull();
  });

  it("shows the next days when today holds nothing more, and a clear week when Calendar is empty", () => {
    const tomorrow: ForYouCard = { ...meeting, id: "calendar:e3", kind: "upcoming", title: "Investor call", when: "Tomorrow · 9:00 – 9:30" };
    const props = renderView({ upcoming: [tomorrow] });
    const section = screen.getByTestId("feed-for-you-upcoming");
    expect(within(section).getByRole("heading", { name: "Investor call" })).toBeInTheDocument();
    fireEvent.click(within(section).getByRole("button", { name: "Prepare with One" }));
    expect(props.onAsk).toHaveBeenCalledWith(expect.not.stringContaining("today"));
    expect(screen.queryByTestId("feed-for-you-caught-up")).toBeNull();
    cleanup();
    const clear = renderView({ weekClear: true });
    fireEvent.click(within(screen.getByTestId("feed-for-you-week-clear")).getByRole("button", { name: "Plan my week with One" }));
    expect(clear.onAsk).toHaveBeenCalledWith(WEEK_PLAN_PROMPT);
    expect(screen.queryByTestId("feed-for-you-caught-up")).toBeNull();
  });

  it("shows mail waiting for a reply with a catch-up through One", () => {
    const onOpenMail = vi.fn();
    const props = renderView({
      inbox: { count: 3, lines: [{ id: "t1", from: "Priya", subject: "Contract draft" }] },
      onOpenMail,
    });
    const card = screen.getByTestId("feed-for-you-inbox");
    expect(within(card).getByRole("heading", { name: "3 emails need your reply" })).toBeInTheDocument();
    expect(within(card).getByText("Priya")).toBeInTheDocument();
    expect(within(card).getByText("From Gmail").className).toContain("break-words");
    expect(within(card).getByText("From Gmail").className).not.toContain("truncate");
    const inboxLine = within(card).getByText("Priya").closest("li")!;
    expect(inboxLine.className).toContain("break-words");
    expect(inboxLine.className).not.toContain("truncate");
    fireEvent.click(within(card).getByRole("button", { name: "Catch up with One" }));
    expect(props.onAsk).toHaveBeenCalledWith(INBOX_CATCH_UP_PROMPT);
    fireEvent.click(within(card).getByRole("button", { name: "Open Mail" }));
    expect(onOpenMail).toHaveBeenCalled();
    fireEvent.click(within(card).getByRole("button", { name: /^Hide emails/ }));
    expect(props.onHide).toHaveBeenCalledWith("gmail:needs-reply");
  });

  it("shows the sandbox's news and ideas, and a placeholder while they are being made", () => {
    const props = renderView({
      suggestions: [
        { id: "n1", kind: "news", title: "F1 2027 calendar announced", summary: "Two new races.", why: "Because you follow F1",
          topic: "Formula 1", url: "https://news.example/f1", source: "news.example" },
        { id: "i1", kind: "idea", title: "Plan a race weekend", summary: "Pick one race to watch live.", why: "Because you follow F1",
          topic: "Formula 1", url: null, source: null },
      ],
      picks: { preparing: false, status: "ready" },
    });
    const [news, idea] = screen.getAllByTestId("feed-for-you-pick");
    expect(within(news!).getByRole("link", { name: /Read/ })).toHaveAttribute("href", "https://news.example/f1");
    expect(within(idea!).queryByRole("link")).toBeNull();
    fireEvent.click(within(idea!).getByRole("button", { name: "Do this with One" }));
    expect(props.onAsk).toHaveBeenCalledWith(expect.stringContaining("Plan a race weekend"));
    fireEvent.click(within(news!).getByRole("button", { name: "Hide F1 2027 calendar announced" }));
    expect(props.onHide).toHaveBeenCalledWith("pick:n1");
    cleanup();
    renderView({ picks: { preparing: true, status: null } });
    const preparingEl = screen.getByTestId("feed-for-you-picks-preparing");
    expect(preparingEl).toBeInTheDocument();
    expect(preparingEl.textContent).toContain("One is picking news and ideas for you");
    expect(preparingEl.textContent).not.toMatch(/[….]$/);
    expect(preparingEl.querySelectorAll(".animate-pulse").length).toBeGreaterThan(0);
    expect(screen.queryByTestId("feed-for-you-caught-up")).toBeNull();
    cleanup();
    renderView({ picks: { preparing: false, status: "background_off" } });
    expect(screen.getByTestId("feed-for-you-background-off")).toBeInTheDocument();
  });

  it("shows a story's own picture on its news card, and leaves it out when it fails or for ideas", () => {
    renderView({
      suggestions: [
        { id: "n1", kind: "news", title: "F1 2027 calendar announced", summary: "Two new races.", why: "Because you follow F1",
          topic: "Formula 1", url: "https://news.example/f1", source: "news.example", image: "https://cdn.news.example/f1.jpg" },
        { id: "n2", kind: "news", title: "Ferrari unveils its car", summary: "", why: "",
          topic: "Formula 1", url: "https://news.example/ferrari", source: "news.example", image: null },
        { id: "i1", kind: "idea", title: "Plan a race weekend", summary: "Pick one race.", why: "",
          topic: "Formula 1", url: null, source: null, image: null },
      ],
      picks: { preparing: false, status: "ready" },
    });
    const [withPicture, without, idea] = screen.getAllByTestId("feed-for-you-pick");
    const picture = within(withPicture!).getByTestId("feed-for-you-pick-image");
    expect(picture).toHaveAttribute("src", "https://cdn.news.example/f1.jpg");
    expect(picture).toHaveAttribute("referrerpolicy", "no-referrer");
    expect(picture).toHaveAttribute("alt", "");
    expect(within(without!).queryByTestId("feed-for-you-pick-image")).toBeNull();
    expect(within(idea!).queryByTestId("feed-for-you-pick-image")).toBeNull();
    expect(idea).toHaveAttribute("data-kind", "idea");
    fireEvent.error(picture);
    expect(within(withPicture!).queryByTestId("feed-for-you-pick-image")).toBeNull();
    expect(within(withPicture!).getByRole("heading", { name: "F1 2027 calendar announced" })).toBeInTheDocument();
  });

  it("keeps yesterday's picks under Earlier until today's arrive", () => {
    const pick = { id: "n1", kind: "news" as const, title: "Yesterday's race", summary: "", why: "", topic: "F1",
      url: "https://news.example/a", source: "news.example" };
    const yesterday = new Date(now - 20 * 3_600_000).toISOString();
    renderView({ suggestions: [pick], picks: { preparing: true, status: "ready", generatedAt: yesterday } });
    const earlier = screen.getByTestId("feed-for-you-earlier");
    expect(within(earlier).getByRole("heading", { name: "Earlier" })).toBeInTheDocument();
    expect(within(earlier).getByText("Yesterday's race")).toBeInTheDocument();
    const today = screen.getByTestId("feed-for-you-picks");
    const compactPreparing = within(today).getByTestId("feed-for-you-picks-preparing");
    expect(compactPreparing).toBeInTheDocument();
    expect(compactPreparing.querySelectorAll(".animate-pulse")).toHaveLength(0);
    expect(within(today).queryByText("Yesterday's race")).toBeNull();
    cleanup();
    renderView({ suggestions: [pick], picks: { preparing: false, status: "ready", generatedAt: new Date(now - 3_600_000).toISOString() } });
    expect(screen.queryByTestId("feed-for-you-earlier")).toBeNull();
    expect(within(screen.getByTestId("feed-for-you-picks")).getByText("Yesterday's race")).toBeInTheDocument();
    expect(madeBeforeToday(null, now)).toBe(false);
    expect(madeBeforeToday("not a date", now)).toBe(false);
  });

  it("offers to connect Calendar when it is not connected", () => {
    const props = renderView({ calendar: "not-connected" });
    fireEvent.click(within(screen.getByTestId("feed-for-you-connect-calendar")).getByRole("button", { name: "Connect" }));
    expect(props.onConnectCalendar).toHaveBeenCalled();
  });
});

describe("FeedSections", () => {
  it("puts For you and Notifications in the top bar and shows one panel at a time", () => {
    const onTabChange = vi.fn();
    const { rerender } = render(<>
      <TopBarRouteExtensionHost />
      <FeedSections tab="for-you" onTabChange={onTabChange} waiting={3} forYou={<p>suggestions</p>} notifications={<p>alerts</p>} />
    </>);
    const tabs = screen.getByRole("tablist", { name: "Feed sections" });
    const forYou = within(tabs).getByRole("tab", { name: "For you" });
    const notifications = within(tabs).getByRole("tab", { name: "Notifications (3)" });
    expect(forYou).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("suggestions")).toBeVisible();
    const panel = (value: string) => screen.getByTestId(`feed-panel-${value}`).closest('[role="tabpanel"]')!;
    expect(panel("notifications")).toHaveAttribute("aria-hidden", "true");
    expect(notifications).toHaveAttribute("aria-controls", "top-shell-feed-panel-notifications");
    expect(panel("notifications")).toHaveAttribute("aria-labelledby", notifications.id);
    fireEvent.click(notifications);
    expect(onTabChange).toHaveBeenCalledWith("notifications");
    rerender(<>
      <TopBarRouteExtensionHost />
      <FeedSections tab="notifications" onTabChange={onTabChange} waiting={0} forYou={<p>suggestions</p>} notifications={<p>alerts</p>} />
    </>);
    expect(screen.getByRole("tab", { name: "Notifications" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("alerts")).toBeVisible();
    expect(panel("for-you")).toHaveAttribute("aria-hidden", "true");
  });

  it("keeps the tabs in the top bar when Notifications also puts its search there", () => {
    const search = <FeedTopBarContent><input aria-label="Search Feed" /></FeedTopBarContent>;
    const sections = (tab: "for-you" | "notifications") => <>
      <TopBarRouteExtensionHost />
      <FeedSections tab={tab} onTabChange={vi.fn()} waiting={1} forYou={<p>suggestions</p>} notifications={<>{search}<p>alerts</p></>} />
    </>;
    const { container, rerender } = render(sections("notifications"));
    const topBar = () => container.querySelector<HTMLElement>('[data-slot="top-bar-route-extension"]')!;
    expect(within(topBar()).getByRole("tablist", { name: "Feed sections" })).toBeTruthy();
    expect(within(topBar()).getByRole("textbox", { name: "Search Feed" })).toBeTruthy();
    rerender(sections("for-you"));
    expect(within(topBar()).getByRole("tablist", { name: "Feed sections" })).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Search Feed" })).toBeNull();
    rerender(sections("notifications"));
    expect(within(topBar()).getByRole("textbox", { name: "Search Feed" })).toBeTruthy();
  });
});
