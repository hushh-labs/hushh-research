import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const place = vi.hoisted(() => ({ pathname: "/", search: "" }));
vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()),
  usePathname: () => place.pathname,
  useSearchParams: () => new URLSearchParams(place.search),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

import { LocalChat } from "@/components/local-one/local-chat";
import type { LocalAgentBridge, LocalChatMessage, LocalDraft } from "@/lib/desktop/agent";

const at = "2026-12-31T10:00:00.000Z";
const message = (id: string, role: "user" | "assistant", text: string): LocalChatMessage => ({
  id, chatId: "chat:1", role, text, createdAt: at, status: "done", cards: [],
});
const chat = { id: "chat:1", title: "Trip", updatedAt: at };
let saved: LocalChatMessage[];
let hear: (message: LocalChatMessage) => void;
const agent = {
  listChats: vi.fn(async () => (saved.length ? [chat] : [])),
  openChat: vi.fn(async () => saved),
  send: vi.fn(async (text: string) => [message("q3", "user", text), message("a3", "assistant", "New")]),
  regenerate: vi.fn(async () => [message("q4", "user", "Second"), message("a4", "assistant", "Better")]),
  deleteExchange: vi.fn(async () => void (saved = saved.slice(2))),
  rateReply: vi.fn(async () => {}),
  renameChat: vi.fn(async () => {}),
  searchChats: vi.fn(async () => []),
  getFeed: vi.fn(async () => ({ status: "none", generatedAt: null, preparing: false, cards: [] })),
  listDrafts: vi.fn(async (): Promise<LocalDraft[]> => []),
  listFiles: vi.fn(async () => [{ name: "memory.md", text: "- Likes tea\n- Has a cat" }]),
  listPlans: vi.fn(async () => ({
    tasks: [{ id: "t1", title: "Pay rent", dueAt: "2026-12-30T10:00:00.000Z", completed: false }],
    schedules: [],
  })),
  saveDraft: vi.fn(async () => {}),
  getWebSearch: vi.fn(async () => ({ service: null, withKey: [] })),
  onNotice: () => () => {},
  stop: vi.fn(async () => {}),
  onMessage: (listener: (message: LocalChatMessage) => void) => ((hear = listener), () => {}),
};

async function show() {
  const view = render(
    <LocalChat agent={agent as unknown as LocalAgentBridge} onChangeModel={() => {}} onLock={() => {}} />,
  );
  await screen.findByText("Dos");
  return view;
}
const menuOf = (text: string) => {
  const row = screen.getByText(text).closest<HTMLElement>(".one-muse-message-row")!;
  fireEvent.click(within(row).getByRole("button", { name: /^More actions/, hidden: true }));
  return screen.getByRole("group", { name: /^Actions for/ });
};

describe("the offline chat", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    place.pathname = "/";
    place.search = "";
    window.localStorage.clear();
    Element.prototype.scrollIntoView = vi.fn();
    saved = [
      message("q1", "user", "First"), message("a1", "assistant", "Uno"),
      message("q2", "user", "Second"), message("a2", "assistant", "Dos"),
    ];
  });

  it("likes a reply, and takes it back", async () => {
    await show();
    fireEvent.click(within(menuOf("Uno")).getByText("Like"));
    await waitFor(() => expect(agent.rateReply).toHaveBeenLastCalledWith("a1", "up"));
    fireEvent.click(within(menuOf("Uno")).getByText("Like"));
    await waitFor(() => expect(agent.rateReply).toHaveBeenLastCalledWith("a1", null));
  });

  it("deletes an exchange only after the question", async () => {
    await show();
    fireEvent.click(within(menuOf("Uno")).getByText("Delete"));
    expect(agent.deleteExchange).not.toHaveBeenCalled();
    const review = await screen.findByRole("alertdialog");
    fireEvent.click(within(review).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByText("First")).toBeNull());
    expect(agent.deleteExchange).toHaveBeenCalledWith("a1");
    expect(screen.getByText("Second")).toBeTruthy();
  });

  it("answers only the last question again, in its place", async () => {
    await show();
    expect(within(menuOf("Uno")).queryByText("Regenerate")).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(within(menuOf("Dos")).getByText("Regenerate"));
    await screen.findByText("Better");
    expect(screen.queryByText("Dos")).toBeNull();
    expect(screen.getByText("Uno")).toBeTruthy();
  });

  it("shows a long answer in one bubble, and the search above the chats", async () => {
    saved = [message("a1", "assistant", "First part.\n\n- A point\n\nDos")];
    await show();
    expect(document.querySelectorAll(".one-muse-bubble")).toHaveLength(1);
    const list = screen.getByRole("list", { name: /conversations$/ });
    expect(screen.getByRole("searchbox").compareDocumentPosition(list)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it("replies to a message with its words quoted", async () => {
    await show();
    const row = screen.getByText("Uno").closest<HTMLElement>(".one-muse-message-row")!;
    fireEvent.click(within(row).getByRole("button", { name: /^Reply to/, hidden: true }));
    const field = screen.getByRole("textbox", { name: "Message One" });
    fireEvent.change(field, { target: { value: "Why?" } });
    await act(async () => void fireEvent.submit(field.closest("form")!));
    expect(agent.send).toHaveBeenCalledWith("> One: Uno\n\nWhy?", "chat:1", []);
  });

  it("shows the quoted words of a reply as a quote", async () => {
    saved = [message("q1", "user", "> One: Uno\n\nWhy?"), message("a1", "assistant", "Dos")];
    await show();
    expect(screen.getByText("Uno")).toBeTruthy();
    expect(screen.queryByText(/> One/)).toBeNull();
  });

  it("follows new messages at the end, and offers the way back from further up", async () => {
    await show();
    const scrolled = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    const box = screen.getByText("Dos").closest<HTMLElement>(".overflow-y-auto")!;
    Object.defineProperties(box, { scrollHeight: { value: 2_000 }, clientHeight: { value: 500 } });
    const field = screen.getByRole("textbox", { name: "Message One" });
    const send = async () => {
      fireEvent.change(field, { target: { value: "More" } });
      scrolled.mockClear();
      await act(async () => void fireEvent.submit(field.closest("form")!));
    };
    await send();
    await waitFor(() => expect(scrolled).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();

    box.scrollTop = 100;
    fireEvent.scroll(box);
    scrolled.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Jump to latest" }));
    expect(scrolled).toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
  });

  it("asks again after Stop without adding the question twice", async () => {
    saved = [message("q1", "user", "Second"), { ...message("a1", "assistant", "Dos"), status: "stopped" }];
    await show();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("Better");
    expect(agent.regenerate).toHaveBeenCalledWith("a1");
    expect(screen.getAllByText("Second")).toHaveLength(1);
  });

  it("brings back an unsent message, and keeps it with its chat", async () => {
    agent.listDrafts.mockResolvedValueOnce([{ chatId: "chat:1", text: "Half a thought" }]);
    const onLock = vi.fn();
    render(<LocalChat agent={agent as unknown as LocalAgentBridge} onChangeModel={() => {}} onLock={onLock} />);
    await screen.findByText("Dos");
    const field = () => screen.getByRole("textbox", { name: "Message One" }) as HTMLTextAreaElement;
    expect(field().value).toBe("Half a thought");
    fireEvent.click(screen.getAllByRole("button", { name: /new chat/i })[0]!);
    expect(field().value).toBe("");
    fireEvent.change(field(), { target: { value: "Something new" } });
    fireEvent.click(screen.getByTestId("local-sidebar-profile-trigger"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Lock" }));
    await waitFor(() => expect(onLock).toHaveBeenCalled());
    expect(agent.saveDraft).toHaveBeenCalledWith(null, "Something new");
  });

  it("gives the keyboard back to the sidebar after Search and voice", async () => {
    await show();
    const row = screen.getByTestId("local-sidebar-profile-trigger");
    row.focus();
    fireEvent.click(row);
    fireEvent.click(screen.getByRole("menuitem", { name: "Search and voice" }));
    const sheet = await screen.findByRole("dialog", { name: "Search and voice" });
    await waitFor(() => expect(sheet.contains(document.activeElement)).toBe(true));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(row));
  });

  it("opens Dashboard, Connect and Feed, and keeps the draft", async () => {
    const pushed = vi.spyOn(window.history, "pushState");
    const view = await show();
    const field = () => screen.getByRole("textbox", { name: "Message One" }) as HTMLTextAreaElement;
    fireEvent.change(field(), { target: { value: "Half a thought" } });
    const pages = [
      ["Dashboard", "/one", /^Agents/],
      ["Connect", "/one/connect", "Connect"],
      ["Feed", "/one/feed", "Feed"],
    ] as const;
    const again = () =>
      view.rerender(
        <LocalChat agent={agent as unknown as LocalAgentBridge} onChangeModel={() => {}} onLock={() => {}} />,
      );
    for (const [label, address, heading] of pages) {
      fireEvent.click(screen.getByRole("button", { name: label }));
      expect(pushed).toHaveBeenLastCalledWith(null, "", address);
      place.pathname = address;
      again();
      expect(screen.getByRole("heading", { name: heading })).toBeTruthy();
    }
    place.pathname = "/";
    again();
    expect(field().value).toBe("Half a thought");
    window.history.replaceState(null, "", "/");
  });

  it("keeps what is typed during an answer, and sends it afterwards", async () => {
    await show();
    const answer = { ...message("a3", "assistant", "Working"), status: "running" as const };
    agent.send.mockResolvedValueOnce([message("q3", "user", "Third"), answer]);
    const type = (text: string) => {
      const box = screen.getByRole("textbox", { name: "Message One" });
      fireEvent.change(box, { target: { value: text } });
      fireEvent.submit(box.closest("form")!);
    };
    type("Third");
    await screen.findByText("Working");
    type("Fourth");
    type("Fifth");
    const queue = await screen.findByRole("region", { name: "Queued messages" });
    expect(within(queue).getByText("2 queued")).toBeTruthy();
    fireEvent.click(within(queue).getByRole("button", { name: "Remove queued message 2" }));
    expect(agent.send).toHaveBeenCalledTimes(1);
    act(() => hear({ ...answer, status: "done", text: "Finished" }));
    await waitFor(() => expect(agent.send).toHaveBeenCalledTimes(2));
    expect(agent.send).toHaveBeenLastCalledWith("Fourth", "chat:1", []);
    expect(agent.stop).not.toHaveBeenCalled();
  });

  it("sends a suggested next step, only from the newest reply", async () => {
    const followUps = ["Shorter", "Longer"].map((label) => ({ label, prompt: label, kind: "reply" as const }));
    saved = saved.map((old) => (old.role === "assistant" ? { ...old, followUps } : old));
    await show();
    fireEvent.click(screen.getByRole("button", { name: "Shorter" }));
    await waitFor(() => expect(agent.send).toHaveBeenCalledWith("Shorter", "chat:1", []));
  });

  it("counts what is saved here, and says which agents need an account", async () => {
    const pushed = vi.spyOn(window.history, "pushState");
    const view = await show();
    const open = (search: string) => {
      Object.assign(place, { pathname: "/one", search });
      view.rerender(
        <LocalChat agent={agent as unknown as LocalAgentBridge} onChangeModel={() => {}} onLock={() => {}} />,
      );
    };
    const item = (id: string, folderId: string | null, more = {}) => ({ id, kind: "file", folderId, ...more });
    const items = [item("a", null), item("b", null, { trashedAt: 1 }), item("c", "d"), item("d", null, { kind: "folder", trashedAt: 1 })];
    vi.stubGlobal("__HUSHH_DESKTOP__", { library: { list: async () => items } });
    open("");
    expect((await screen.findByText("file")).parentElement?.textContent).toContain("1");
    expect((await screen.findByText("saved")).parentElement?.textContent).toContain("2");
    // The app's page-wide link handler would load the web's page, which locks the vault.
    for (const tile of screen.getAllByRole("link")) expect(tile.dataset.noRouteTransition).toBe("true");
    fireEvent.click(screen.getByRole("link", { name: "Open Mail" }));
    expect(pushed).toHaveBeenLastCalledWith(null, "", "/one?open=gmail");
    open("open=gmail");
    expect(screen.getByRole("heading", { name: "Mail" })).toBeTruthy();
    expect(screen.getByText(/needs an account/)).toBeTruthy();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  });

  it("closes the sidebar, and keeps it closed the next time", async () => {
    const view = await show();
    fireEvent.click(screen.getByRole("button", { name: "Close sidebar" }));
    view.unmount();
    await show();
    fireEvent.click(screen.getByRole("button", { name: "Open sidebar" }));
    expect(screen.queryByRole("button", { name: "Open sidebar" })).toBeNull();
  });
});
